# threetwo-acquisition-service
 A ThreeTwo service for interacting with various torrent clients

## Finished torrents (env)
- `TORRENT_POLL_MS` (default 60000): how often finished torrents of wanted comics are handed to core's `library.importDownloadedComic`. A torrent counts as finished only when every qBittorrent signal says so (progress 1, a completed/seeding state, `amount_left` 0, `completion_on` set, the chosen file's progress 1); core then checks the file landed (size and stability) before importing.
- `DOWNLOAD_PATH_MAP` (default unset: paths unchanged): `<qBittorrent save path prefix>=><same folder as core sees it>`, e.g. `/downloads=>/comics/incoming`. The mapped path must lie inside core's `COMICS_DIRECTORY`. Unverified against a real deployment: check what both containers mount.
