'use strict';
// Qobuz support for node-sonos-http-api (added for nfc-music).
//
//   /{room}/qobuz/{queue|play|now|next}/album:{id}
//     queue = add to end, play = add to end and start playing it,
//     now = insert after current track and play, next = insert after current track
//   /{room}/qobuz/{queue|now|next}/track:{id}
//   /{room}/qobuz/{queue|now|next}/playlist:{id}
//   /{room}/qobuz/{queue|now|next}/tracks:{id},{id},...
//
// Items go into the normal Sonos queue, exactly like the spotify action.
// URI formats were taken from Qobuz favourites saved in the Sonos app.
// SN / ACCOUNT_TOKEN are specific to the Qobuz account linked in Sonos.

const SID = 31;
const SERVICE_TYPE = 7943; // SID * 256 + 7
const SN = process.env.QOBUZ_SONOS_SN || 37;
const ACCOUNT_TOKEN = process.env.QOBUZ_SONOS_TOKEN || '3ce856b6';

const TYPES = {
  album: {
    uri: (id) => `x-rincon-cpcontainer:1004706calbum%3A${id}?sid=${SID}&flags=28780&sn=${SN}`,
    itemId: (id) => `1004706calbum%3A${id}`,
    upnpClass: 'object.container.album.musicAlbum',
  },
  playlist: {
    uri: (id) => `x-rincon-cpcontainer:10062c6cplaylist%3A${id}?sid=${SID}&flags=11372&sn=${SN}`,
    itemId: (id) => `10062c6cplaylist%3A${id}`,
    upnpClass: 'object.container.playlistContainer',
  },
  track: {
    uri: (id) => `x-sonos-http:track%3a${id}%3a7.flac?sid=${SID}&flags=8232&sn=${SN}`,
    itemId: (id) => `10032020track%3a${id}`,
    upnpClass: 'object.item.audioItem.musicTrack',
  },
};

function getMetadata(type, id) {
  const t = TYPES[type];
  return `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"
        xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">
        <item id="${t.itemId(id)}" parentID="${t.itemId(id)}" restricted="true"><dc:title></dc:title><upnp:class>${t.upnpClass}</upnp:class>
        <desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON${SERVICE_TYPE}_X_#Svc${SERVICE_TYPE}-${ACCOUNT_TOKEN}-Token</desc></item></DIDL-Lite>`;
}

// returns [{ uri, metadata }, ...]
function getItems(value) {
  const [type, ids] = value.split(':');
  if (type === 'tracks') {
    return ids.split(',').filter(Boolean).map((id) => ({ uri: TYPES.track.uri(id), metadata: getMetadata('track', id) }));
  }
  if (!TYPES[type] || !ids) {
    throw new Error(`Unknown qobuz item "${value}", expected album:<id>, track:<id>, playlist:<id> or tracks:<id>,<id>`);
  }
  return [{ uri: TYPES[type].uri(ids), metadata: getMetadata(type, ids) }];
}

// add items in order, starting at position (0 = end of queue).
// Items Sonos rejects (e.g. tracks not streamable in this region) are skipped.
function addAll(coordinator, items, position) {
  let first;
  let added = 0;
  let promise = Promise.resolve();
  items.forEach((item) => {
    promise = promise
      .then(() => coordinator.addURIToQueue(item.uri, item.metadata, position > 0, position > 0 ? position + added : 0))
      .then((status) => {
        added++;
        if (first === undefined) first = status && status.firsttracknumberenqueued;
      })
      .catch((err) => {
        if (items.length === 1) throw err;
        console.error(`qobuz: skipping ${item.uri}: ${err.message}`);
      });
  });
  return promise.then(() => {
    if (!added) throw new Error('Sonos rejected every qobuz item');
    return first;
  });
}

function qobuz(player, values) {
  const action = values[0];
  const items = getItems(decodeURIComponent(values[1]));
  const coordinator = player.coordinator;
  const nextTrackNo = coordinator.state.trackNo + 1;

  if (action === 'queue') {
    return addAll(coordinator, items, 0);
  } else if (action === 'play') {
    // add to the end of the queue and start playing from the first added track
    return coordinator.setAVTransport(`x-rincon-queue:${coordinator.uuid}#0`)
      .then(() => addAll(coordinator, items, 0))
      .then((first) => (first ? coordinator.trackSeek(first) : null))
      .then(() => coordinator.play());
  } else if (action === 'now') {
    return coordinator.setAVTransport(`x-rincon-queue:${coordinator.uuid}#0`)
      // after a clearqueue the cached trackNo can point past the end of the
      // (now empty) queue, so fall back to appending
      .then(() => addAll(coordinator, items, nextTrackNo).catch(() => addAll(coordinator, items, 0)))
      .then((first) => coordinator.trackSeek(first || nextTrackNo))
      .then(() => coordinator.play());
  } else if (action === 'next') {
    return addAll(coordinator, items, nextTrackNo);
  }
  return null;
}

module.exports = function (api) {
  api.registerAction('qobuz', qobuz);
};
