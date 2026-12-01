
artwork is from this link
https://bendodson.com/projects/itunes-artwork-finder/

list.csv has is in the format of
```
artist,album,nfc-tag,artwork
```
the nfc tag can be a range for formats

```
<!-- album id -->
spotify:album:1ZQ2jyZ1K4XQYQY2YQZ1YQ
<!-- track id -->
spotify:track:1ZQ2jyZ1K4XQYQY2YQZ1YQ 
<!-- playlist id -->
spotify:playlist:1ZQ2jyZ1K4XQYQY2YQZ1YQ
<!-- playlists but for a user -->
spotify:user:spotify:playlist:37i9dQZF1EuTFhT4Qq3qWM
<!-- applemusic format -->
applemusic:album:1ZQ2jyZ1K4XQYQY2YQZ1YQ
<!-- command to be sent to the user -->
command:say/hi%20there
```

this list file is just a reference for me to keep track. each spotify ID is taken from the url of the album/track/playlist and is put on the card with nfc tools https://play.google.com/store/apps/details?id=com.wakdev.wdnfc&hl=en_AU&gl=US&pli=1 
## Qobuz (via Music Assistant + Sonos)

Spotify is no longer used. Everything still goes into the normal **Sonos queue**
through node-sonos-http-api, but as Qobuz items:

- **New cards** can be written as `qobuz:album:<id>`, `qobuz:track:<id>`,
  `qobuz:playlist:<id>`, or a Qobuz share link (`https://open.qobuz.com/album/<id>`).
- **Old spotify cards still work.** The spotify id on the card is looked up on
  Spotify's public embed page (title + artist, or the track list for playlists),
  then searched on Qobuz through Music Assistant. The match is saved to
  `qobuz_map.json`; edit that file to correct a bad match or add one by hand
  (e.g. `"spotify:album:xyz": { "qobuz": "album:<qobuz id>" }`).
- Tap behaviour is unchanged: first tap adds to the end of the queue, tapping the
  same card again clears the queue and plays it now. `|shuffle` still works.

### Setup on a new Pi

1. Music Assistant with the Qobuz provider, reachable at `music_assistant.url`
   in `usersettings.json` (default `http://127.0.0.1:8095`). Only used for search.
2. Create a long-lived token in Music Assistant (Settings → profile) and save it:
   `echo '<token>' > .ma_token` (git-ignored).
3. Copy `sonos-http-api/qobuz.js` into node-sonos-http-api's `lib/actions/` and
   restart it. It needs Qobuz linked in the Sonos app. `SN` / `ACCOUNT_TOKEN` at
   the top of the file are specific to the linked Qobuz account; to find them,
   save any Qobuz album as a Sonos favourite and look at its `sn=` and
   `SA_RINCON7943_X_#Svc7943-<token>-Token` values.
4. `npm start` (runs `lib/ultralight.js`). Cards are read without a password.
