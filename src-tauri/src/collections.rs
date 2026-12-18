use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hasher};
use std::sync::RwLock;
use tauri::{AppHandle, State};

use crate::{storage, write_json_async, PersistenceState};

pub const MAX_COLLECTIONS_BYTES: usize = 16 * 1024 * 1024;
const MAX_PLAYLISTS: usize = 1_000;
const MAX_TRACKS_PER_PLAYLIST: usize = 100_000;
const MAX_TRACK_ID_CHARS: usize = 256;
const MAX_PLAYLIST_NAME_CHARS: usize = 80;
const MAX_PLAYLIST_ID_CHARS: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Playlist {
    id: String,
    name: String,
    track_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Collections {
    version: u8,
    next_playlist_id: u64,
    favorite_track_ids: Vec<String>,
    playlists: Vec<Playlist>,
}

impl Default for Collections {
    fn default() -> Self {
        Self {
            version: 1,
            next_playlist_id: 1,
            favorite_track_ids: Vec::new(),
            playlists: Vec::new(),
        }
    }
}

pub struct CollectionsState(pub RwLock<Collections>);

fn bounded(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn sanitize_track_ids(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter_map(|value| {
            let id = bounded(value.trim(), MAX_TRACK_ID_CHARS);
            if id.is_empty() || !seen.insert(id.clone()) {
                None
            } else {
                Some(id)
            }
        })
        .take(MAX_TRACKS_PER_PLAYLIST)
        .collect()
}

fn playlist_number(id: &str) -> Option<u64> {
    id.strip_prefix("playlist:")?
        .parse()
        .ok()
        .filter(|id| *id > 0)
}

fn sanitize(requested: Collections) -> Collections {
    let mut used_ids = HashSet::new();
    let mut highest_id = 0;
    let playlists = requested
        .playlists
        .into_iter()
        .filter_map(|playlist| {
            let id = bounded(playlist.id.trim(), MAX_PLAYLIST_ID_CHARS);
            let number = playlist_number(&id)?;
            if !used_ids.insert(id.clone()) {
                return None;
            }
            highest_id = highest_id.max(number);
            let name = bounded(playlist.name.trim(), MAX_PLAYLIST_NAME_CHARS);
            Some(Playlist {
                id,
                name: if name.is_empty() {
                    format!("歌单 {number}")
                } else {
                    name
                },
                track_ids: sanitize_track_ids(playlist.track_ids),
            })
        })
        .take(MAX_PLAYLISTS)
        .collect();

    Collections {
        version: 1,
        next_playlist_id: requested
            .next_playlist_id
            .max(highest_id.saturating_add(1))
            .max(1),
        favorite_track_ids: sanitize_track_ids(requested.favorite_track_ids),
        playlists,
    }
}

fn valid_track_id(id: &str) -> bool {
    !id.trim().is_empty() && id.chars().count() <= MAX_TRACK_ID_CHARS
}

fn valid_tracks(ids: &[String]) -> bool {
    ids.len() <= MAX_TRACKS_PER_PLAYLIST && ids.iter().all(|id| valid_track_id(id))
}

fn validate(requested: &Collections) -> Result<(), String> {
    if requested.version != 1
        || requested.playlists.len() > MAX_PLAYLISTS
        || !valid_tracks(&requested.favorite_track_ids)
    {
        return Err("invalid collections or size limit exceeded".to_string());
    }
    let mut seen = HashSet::new();
    for playlist in &requested.playlists {
        let id = playlist.id.trim();
        if playlist_number(id).is_none()
            || id.chars().count() > MAX_PLAYLIST_ID_CHARS
            || !seen.insert(id)
            || playlist.name.chars().count() > MAX_PLAYLIST_NAME_CHARS
            || !valid_tracks(&playlist.track_ids)
        {
            return Err("invalid or duplicate playlist".to_string());
        }
    }
    Ok(())
}

fn decode(raw: &Value) -> Result<Collections, String> {
    let requested = Collections::deserialize(raw).map_err(|error| error.to_string())?;
    validate(&requested)?;
    Ok(sanitize(requested))
}

// Recovery is only for an existing file. Never accept partial input from IPC.
fn recover(raw: &Value) -> Collections {
    let ids = |value: &Value| {
        value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let playlists = raw["playlists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            Some(Playlist {
                id: item["id"].as_str()?.to_owned(),
                name: item["name"].as_str().unwrap_or_default().to_owned(),
                track_ids: ids(&item["trackIds"]),
            })
        })
        .collect();
    sanitize(Collections {
        version: 1,
        next_playlist_id: raw["nextPlaylistId"].as_u64().unwrap_or(1),
        favorite_track_ids: ids(&raw["favoriteTrackIds"]),
        playlists,
    })
}

pub fn load(app: &AppHandle) -> Result<Collections, String> {
    let limit = MAX_COLLECTIONS_BYTES as u64;
    let raw = storage::read_optional_json_with_limit(app, "collections.json", limit)?;
    let Some(raw) = raw else {
        return Ok(Collections::default());
    };
    match decode(&raw) {
        Ok(collections) => Ok(collections),
        Err(error) => {
            // Keep a copy before a subsequent user edit replaces the original.
            // Repeated launches of the same file share a recovery copy.
            let mut hash = DefaultHasher::new();
            hash.write(&serde_json::to_vec(&raw).map_err(|error| error.to_string())?);
            let backup = format!("collections.recovery-{:016x}.json", hash.finish());
            storage::write_json(app, &backup, &raw)?;
            eprintln!("[collections] {error}; saved original data to {backup}");
            Ok(recover(&raw))
        }
    }
}

#[tauri::command]
pub fn get_collections(state: State<'_, CollectionsState>) -> Result<Collections, String> {
    state
        .0
        .read()
        .map(|value| value.clone())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn save_collections(
    app: AppHandle,
    state: State<'_, CollectionsState>,
    persistence: State<'_, PersistenceState>,
    collections: String,
) -> Result<Collections, String> {
    if collections.len() > MAX_COLLECTIONS_BYTES {
        return Err("collections payload is too large".to_string());
    }
    let raw: Value = serde_json::from_str(&collections).map_err(|error| error.to_string())?;
    let value = decode(&raw)?;
    let data = serde_json::to_value(&value).map_err(|error| error.to_string())?;
    // storage::write_json uses pretty JSON. Its output must fit the read limit.
    let file_size = serde_json::to_vec_pretty(&data)
        .map_err(|error| error.to_string())?
        .len();
    if file_size > MAX_COLLECTIONS_BYTES {
        return Err("collections file is too large".to_string());
    }
    write_json_async(app, persistence.0.clone(), "collections.json", data).await?;
    *state.0.write().map_err(|error| error.to_string())? = value.clone();
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::{decode, recover};
    use serde_json::json;

    #[test]
    fn preserves_playlist_order_and_deduplicates_track_ids() {
        let value = decode(&json!({
            "version": 1,
            "nextPlaylistId": 1,
            "favoriteTrackIds": ["track:a", "track:a", "track:b"],
            "playlists": [
                {"id": "playlist:4", "name": "  驾车  ", "trackIds": ["track:b", "track:a", "track:b"]},
                {"id": "playlist:2", "name": "安静", "trackIds": ["track:c"]}
            ]
        }))
        .unwrap();
        let encoded = serde_json::to_value(value).unwrap();

        assert_eq!(encoded["version"], 1);
        assert_eq!(encoded["nextPlaylistId"], 5);
        assert_eq!(encoded["favoriteTrackIds"], json!(["track:a", "track:b"]));
        assert_eq!(encoded["playlists"][0]["name"], "驾车");
        assert_eq!(
            encoded["playlists"][0]["trackIds"],
            json!(["track:b", "track:a"])
        );
        assert_eq!(encoded["playlists"][1]["id"], "playlist:2");
    }

    #[test]
    fn damaged_playlist_does_not_discard_other_playlists_or_favorites() {
        let raw = json!({
            "version": 1,
            "nextPlaylistId": 2,
            "favoriteTrackIds": ["track:a", "track:b"],
            "playlists": [
                {"id": "playlist:1", "name": "one", "trackIds": null},
                {"id": "playlist:2", "name": "two", "trackIds": ["track:b"]}
            ]
        });
        assert!(decode(&raw).is_err());
        let restored = recover(&raw);
        assert_eq!(restored.favorite_track_ids, ["track:a", "track:b"]);
        assert_eq!(restored.playlists.len(), 2);
        assert!(restored.playlists[0].track_ids.is_empty());
        assert_eq!(restored.playlists[1].track_ids, ["track:b"]);
        assert_eq!(restored.next_playlist_id, 3);
    }

    #[test]
    fn invalid_snapshots_cannot_clear_or_silently_truncate_collections() {
        assert!(decode(&json!({})).is_err());
        let item = json!({"id": "playlist:1", "name": "one", "trackIds": []});
        let mut raw = json!({
            "version": 1, "nextPlaylistId": 2, "favoriteTrackIds": [],
            "playlists": [item, item]
        });
        assert!(decode(&raw).is_err());
        raw["playlists"] = json!([]);
        raw["favoriteTrackIds"] = json!(["x".repeat(257)]);
        assert!(decode(&raw).is_err());
        raw["favoriteTrackIds"] = json!([]);
        assert!(decode(&raw).is_ok());
        raw["version"] = json!(9);
        assert!(decode(&raw).is_err());
        assert_eq!(recover(&raw).version, 1);
    }
}
