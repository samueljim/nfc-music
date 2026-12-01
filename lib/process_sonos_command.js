const fs = require('fs');
const { to_qobuz, parse_qobuz } = require('./qobuz_lookup');

function csvJSON(csv) {
  const lines = csv.split('\n')
  const result = []
  const headers = lines[0].split(',')

  for (let i = 1; i < lines.length; i++) {
    if (!lines[i])
      continue
    const obj = {}
    const currentline = lines[i].split(',')

    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = currentline[j]
    }
    result.push(obj)
  }
  return result
}

let list = csvJSON(fs.readFileSync('list.csv', 'utf-8'));

var { sonos_room, group_with, sonos_http_api, reset_repeat, reset_shuffle, reset_crossfade, music_assistant = {} } = JSON.parse(
  fs.readFileSync('usersettings.json', 'utf-8')
);

const get_sonos_url = (sonos_instruction, service_type) => {
  if (service_type == 'completeurl') {
    return sonos_instruction;
  }
  if (service_type == 'path') {
    return sonos_http_api + sonos_instruction;
  }
  return sonos_http_api + '/' + sonos_room + '/' + sonos_instruction;
};

const is_playing = async () => {
  try {
    const res = await fetch(get_sonos_url('state'));
    const { playbackState } = await res.json();
    return playbackState === 'PLAYING' || playbackState === 'TRANSITIONING';
  } catch (e) {
    console.error(`Couldn't get Sonos state: ${e.message}`);
    return false;
  }
};

// we replace the queue if the command is a repeat of the last command. otherwise we add to the queue
// we can also add a command to clear the queue if we want to start fresh

let last_command = '';

module.exports = async function process_sonos_command(received_text = '') {
  let service_type, sonos_instruction;
  let received_text_split = received_text.split('|');

  // strip control characters / nulls that can be left over from the card read
  let command_text = received_text_split[0].replace(/[\x00-\x1F\x7F]/g, '').trim();
  console.log(`${command_text}`);

  let keep_queue = true
  if (command_text == last_command) {
    console.log('Command is a repeat of the last command. Replacing queue.');
    keep_queue = false;
  }
  last_command = command_text;

  let group = true; // i always want to group these two but i might change my mind later so let's keep it as a variable
  let shuffle = received_text_split?.[1]?.includes('shuffle') || false;

  // Qobuz cards, and old spotify cards (translated to the same album/track on Qobuz),
  // are added to the Sonos queue through the node-sonos-http-api `qobuz` action
  if (command_text.startsWith('spotify:') || parse_qobuz(command_text)) {
    const metadata = list.find(e => e.Webhook?.trim() == command_text);
    const qobuz_item = await to_qobuz(command_text, metadata, music_assistant);
    if (!qobuz_item) return;
    service_type = 'qobuz';
    // repeat tap: clear the queue and play now.
    // first tap: add to the end of the queue, and start playing it if nothing is playing.
    let action = 'now';
    if (keep_queue) action = (await is_playing()) ? 'queue' : 'play';
    sonos_instruction = `qobuz/${action}/${qobuz_item}`;
  } else if (command_text.startsWith('path:')) {
    service_type = 'path';
    sonos_instruction = command_text.slice(5);
  } else if (command_text.startsWith('apple:')) {
    service_type = 'applemusic';
    sonos_instruction = `applemusic/${keep_queue ? 'queue' : 'now'}/${command_text.slice(6)}`;
  } else if (command_text.startsWith('applemusic:')) {
    service_type = 'applemusic';
    sonos_instruction = `applemusic/${keep_queue ? 'queue' : 'now'}/${command_text.slice(11)}`;
  } else if (command_text.startsWith('bbcsounds:')) {
    service_type = 'bbcsounds';
    sonos_instruction = 'bbcsounds/play/' + command_text.slice(10);
  } else if (command_text.startsWith('http')) {
    service_type = 'completeurl';
    sonos_instruction = command_text;
  } else if (command_text.startsWith('tunein:')) {
    service_type = 'tunein';
    sonos_instruction = 'tunein/play/' + command_text.slice(7);
  } else if (command_text.startsWith('favorite:')) {
    service_type = 'favorite';
    sonos_instruction = 'favorite/' + command_text.slice(9);
  } else if (command_text.startsWith('amazonmusic:')) {
    service_type = 'amazonmusic';
    sonos_instruction = `amazonmusic/${keep_queue ? 'queue' : 'now'}/${command_text.slice(12)}`;
  } else if (command_text.startsWith('playlist:')) {
    service_type = 'sonos_playlist';
    sonos_instruction = 'playlist/' + command_text.slice(9);
  } else if (command_text.startsWith('command:')) {
    service_type = 'command';
    sonos_instruction = command_text.slice(8);
  } else if (command_text.startsWith('room:')) {
    sonos_room = command_text.slice(5);
    console.log(`Sonos room changed to ${sonos_room}`);
    return;
  }

  if (!service_type) {
    console.log(
      'Service type not recognised. Text should begin ' +
      "'qobuz', 'spotify', 'tunein', 'favorite', 'amazonmusic', 'apple'/'applemusic', 'bbcsounds', 'command', 'http', 'playlist', or 'room'."
    );
    return;
  }

  console.log("Detected '%s' service request", service_type);

  let metadata = list.find(e => e.Webhook == command_text);
  if (metadata?.Album) {
    console.log('playing album: ' + metadata.Album + ' by ' + metadata.Artist);
  }

  let res;
  if (service_type !== 'command') {
    // if (reset_repeat) {
    //     console.log('Resetting repeat');
    //     res = await fetch(get_sonos_url('repeat/off'));
    //     if (!res.ok)
    //       console.error(
    //           `Unexpected response while turning repeat off: ${res.status}`
    //       );
    // } else {
    //     console.log('Skipping resetting repeat');
    // }   
    // await new Promise((resolve) => setTimeout(resolve, 200));

    if (group && group_with.length > 0) {
      console.log('Grouping speakers');
      for (const group_with_speaker of group_with) {
        // the speaker being added joins our room: /{speaker}/join/{room}
        res = await fetch(`${sonos_http_api}/${encodeURIComponent(group_with_speaker)}/join/${sonos_room}`);
        if (!res.ok)
          console.error(
            `Unexpected response while adding speaker ${group_with_speaker}: ${res.status}`
          );
      }
    } 

    if (!shuffle) {
      console.log('Resetting shuffle');
      res = await fetch(get_sonos_url('shuffle/off'));
      if (!res.ok)
        console.error(
          `Unexpected response while turning shuffle off: ${res.status}`
        );
    } else {
      console.log('Enabling shuffle');
      res = await fetch(get_sonos_url('shuffle/on'));
      if (!res.ok)
        console.error(
          `Unexpected response while turning shuffle on: ${res.status}`
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));

    // if (reset_crossfade) {
    //     console.log('Resetting crossfade');
    //     res = await fetch(get_sonos_url('crossfade/off'));
    //     if (!res.ok)
    //     console.error(
    //         `Unexpected response while turning crossfade off: ${res.status}`
    //     );
    // } else {
    //     console.log('Skipping resetting scrossfade');
    // }
    // await new Promise((resolve) => setTimeout(resolve, 200));
    if (!keep_queue) {
      res = await fetch(get_sonos_url('clearqueue'));
      console.log('Clearing Sonos queue');
      if (!res.ok)
        console.error(
          `Unexpected response while clearing queue: ${res.status}`
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  try {
    const urltoget = get_sonos_url(sonos_instruction, service_type);
    // Perform the requested action on the sonos API
    console.log('Fetching URL via HTTP api: %s', urltoget);
    res = await fetch(urltoget);

    if (!res.ok) {
      console.error(
        `Unexpected response while sending instruction: ${res.status}`
      );
    }
    // console.log('Sonos API reports: ', await res.json());
  } catch (e) {
    console.error(`Error while sending instruction: ${e}`);
  }


  // Wait a bit before processing next record so the API has time to respond to first command
  // e.g. want to seek on a new queue -- need the new queue to exist. Is there a way to check/confirm
  // with Sonos that a prior command is complete? I'm not sure if this a sonos thing or the http API
  // sometimes throwing commands into the ether while Sonos is busy.
  await new Promise((resolve) => setTimeout(resolve, 200));
}