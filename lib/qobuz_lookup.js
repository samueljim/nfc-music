// Turn NFC card text into a Qobuz item that the node-sonos-http-api
// `qobuz` action understands: album:<id> | track:<id> | playlist:<id> | tracks:<id>,<id>,...
//
// Qobuz cards are used directly:
//   qobuz:album:<id>   qobuz:track:<id>   qobuz:playlist:<id>
//   https://open.qobuz.com/album/<id>   (share links)
//
// Old spotify cards are translated: the title/artist (or playlist track list)
// is read from Spotify's public embed page, then searched on Qobuz through
// Music Assistant. Results are saved in qobuz_map.json; edit that file to
// fix a bad match.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MAP_FILE = path.join(ROOT, 'qobuz_map.json');
const TOKEN_FILE = path.join(ROOT, '.ma_token');
const MAX_PLAYLIST_TRACKS = 100;

// ---------- direct qobuz cards ----------

const parse_qobuz = (text) => {
  const card = text.match(/^qobuz:(album|track|playlist):([A-Za-z0-9]+)$/);
  if (card) return `${card[1]}:${card[2]}`;
  const link = text.match(
    /qobuz\.com\/(?:[a-z]{2}-[a-z]{2}\/)?(album|track|playlist)\/(?:[^/?]+\/)?([A-Za-z0-9]+)/
  );
  if (link) return `${link[1]}:${link[2]}`;
  return null;
};

// ---------- music assistant search ----------

const ma_client = (settings = {}) => {
  const url = (settings.url || 'http://127.0.0.1:8095').replace(/\/$/, '');
  let token = process.env.MA_TOKEN || settings.token;
  if (!token && fs.existsSync(TOKEN_FILE)) token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();

  return async (command, args = {}) => {
    const res = await fetch(`${url}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ command, args }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Music Assistant '${command}' failed (${res.status}): ${text}`);
    return JSON.parse(text);
  };
};

const norm = (s = '') =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(.*?\)|\[.*?\]/g, '')
    .replace(/\s+-\s+.*(remaster|version|edition|deluxe|mix).*$/, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const score = (item, title, artist) => {
  const name = norm(item.name);
  const want = norm(title);
  let s = 0;
  if (name === want) s += 3;
  else if (name && want && (name.includes(want) || want.includes(name))) s += 1;
  else return 0; // title has to match at least loosely

  const want_artist = norm(artist);
  const artists = (item.artists || []).map((a) => norm(a.name));
  if (artists.some((a) => a === want_artist)) s += 2;
  else if (artists.some((a) => a && want_artist && (want_artist.includes(a) || a.includes(want_artist)))) s += 1;
  else if (want_artist) return 0; // wrong artist

  // prefer the same version as on the card (e.g. Deluxe), otherwise the plain release
  const version = norm(item.version || '');
  const want_version = norm((title.match(/[(\[](.*?)[)\]]|\s-\s(.*)$/) || []).slice(1).join(' '));
  if (want_version ? version && want_version.includes(version) : !version) s += 0.5;
  return s;
};

// "Remain in Light (Deluxe Version)" -> "Remain in Light"; Qobuz keeps the
// version in a separate field, and searching with it included finds nothing
const base_title = (title = '') =>
  title.replace(/\s*[(\[].*?[)\]]/g, '').replace(/\s+-\s+.*$/, '').trim() || title;

async function search_qobuz(call, type, title, artist) {
  const base = base_title(title);
  const queries = [...new Set([`${artist} ${base}`, `${artist} ${title}`, base])];
  for (const query of queries) {
    const results = await call('music/search', {
      search_query: query.trim(),
      media_types: [type],
      limit: 10,
      providers: ['qobuz'],
    });
    const scored = (results[`${type}s`] || [])
      .map((item) => ({ item, s: score(item, title, artist) }))
      .filter((r) => r.s >= 3) // exact title, or loose title + artist
      .sort((a, b) => b.s - a.s);
    if (scored.length) return scored[0].item;
  }
  return null;
}

// ---------- spotify metadata ----------

const parse_spotify = (uri) => {
  const parts = uri.split(':');
  const id = parts[parts.length - 1];
  const type = parts[parts.length - 2];
  return { type, id, key: `spotify:${type}:${id}` };
};

async function spotify_metadata(type, id) {
  const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) throw new Error(`Spotify embed lookup failed (${res.status})`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Spotify embed page had no data');
  const entity = JSON.parse(m[1]).props.pageProps.state.data.entity;
  return {
    title: entity.name || entity.title,
    artist: entity.subtitle || '',
    tracks: (entity.trackList || []).map((t) => ({ title: t.title, artist: t.subtitle || '' })),
  };
}

// ---------- cache ----------

const load_map = () => {
  try {
    return JSON.parse(fs.readFileSync(MAP_FILE, 'utf-8'));
  } catch {
    return {};
  }
};

const save_entry = (key, entry) => {
  const map = load_map();
  map[key] = entry;
  fs.writeFileSync(MAP_FILE, JSON.stringify(map, null, 2) + '\n');
};

async function map_limit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

async function translate_spotify(spotify_uri, csv_metadata, ma_settings) {
  const { type, id, key } = parse_spotify(spotify_uri);
  const cached = load_map()[key];
  if (cached?.qobuz) return cached.qobuz;

  const call = ma_client(ma_settings);
  let meta;
  try {
    meta = await spotify_metadata(type, id);
  } catch (e) {
    console.error(`${e.message}, falling back to list.csv`);
    meta = { title: csv_metadata?.Album, artist: csv_metadata?.Artist, tracks: [] };
  }
  if (!meta.title) {
    console.error(`Couldn't work out what ${key} is. Add it to qobuz_map.json by hand.`);
    return null;
  }

  if (type === 'album' || type === 'track') {
    const item = await search_qobuz(call, type, meta.title, meta.artist);
    if (!item) {
      console.error(`No Qobuz match for ${type} "${meta.title}" by ${meta.artist}. Add it to qobuz_map.json by hand.`);
      return null;
    }
    const qobuz = `${type}:${item.item_id}`;
    const artists = (item.artists || []).map((a) => a.name).join(', ');
    save_entry(key, {
      qobuz,
      spotify: `${meta.title} - ${meta.artist}`,
      matched: `${item.name}${item.version ? ` (${item.version})` : ''} - ${artists}`,
    });
    console.log(`Mapped ${key} -> qobuz ${qobuz} (${item.name} by ${artists})`);
    return qobuz;
  }

  if (type === 'playlist') {
    const tracks = meta.tracks.slice(0, MAX_PLAYLIST_TRACKS);
    console.log(`Matching ${tracks.length} tracks from playlist "${meta.title}" on Qobuz...`);
    const found = await map_limit(tracks, 4, (t) =>
      search_qobuz(call, 'track', t.title, t.artist).catch(() => null)
    );
    const ids = found.filter(Boolean).map((t) => t.item_id);
    const missing = tracks.filter((_, i) => !found[i]).map((t) => `${t.title} - ${t.artist}`);
    if (!ids.length) {
      console.error(`No tracks from playlist "${meta.title}" found on Qobuz`);
      return null;
    }
    const qobuz = `tracks:${ids.join(',')}`;
    save_entry(key, { qobuz, spotify: `playlist: ${meta.title}`, matched: `${ids.length}/${tracks.length} tracks`, missing });
    console.log(`Mapped playlist ${key} -> ${ids.length}/${tracks.length} qobuz tracks`);
    return qobuz;
  }

  console.error(`Don't know how to translate spotify ${type} cards`);
  return null;
}

// Returns e.g. "album:abc123", or null if the card isn't a qobuz/spotify card or can't be resolved
async function to_qobuz(command_text, csv_metadata, ma_settings) {
  const direct = parse_qobuz(command_text);
  if (direct) return direct;
  if (command_text.startsWith('spotify:')) {
    try {
      return await translate_spotify(command_text, csv_metadata, ma_settings);
    } catch (e) {
      console.error(`Qobuz lookup failed for ${command_text}: ${e.message}`);
    }
  }
  return null;
}

module.exports = { to_qobuz, parse_qobuz, translate_spotify };
