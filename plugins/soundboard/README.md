# Soundboard

Run `/soundboard` to open a private nine-slot soundboard, and pin it to a
sidebar slot (the dotted "+ pin" boxes) to play sounds from anywhere - each
sound's emoji becomes its one-tap button in the strip. The panel appears
only on your device and never becomes a room message. Import an MP3 up to ten
minutes long, drag the ends of the clip on its waveform (or its middle, to move
it), preview it locally, adjust its volume while it plays, name it, and save it
with an emoji. Everything about a saved sound can be changed later, the cut
included.

`/soundboard <link>` adds a sound from [MyInstants](https://www.myinstants.com)
or [Voicemod Tuna](https://tuna.voicemod.net):

```text
/soundboard https://www.myinstants.com/en/instant/vine-boom-sound-70972/
/soundboard https://tuna.voicemod.net/sound/00a9071e-8ed6-4f29-af49-c9005466f41d
```

A sound within the clip limit goes straight into the first empty slot; a longer
one opens in the editor to be cut. It is never played into the call by itself.

Clicking a saved tile mixes the clip into your outgoing P2P call audio, so the
people in the call hear it as audio from you. It still plays while your
microphone is muted; it is disabled while you are deafened or outside a call.

## Limits and privacy

- Nine sounds per identity on each device.
- MP3 imports only, at most 32 MiB and ten minutes long.
- Mono or stereo sources; saved clips are normalized to mono 48 kHz WAV.
- Saved clips are between 0.25 seconds and the host's exposed call-audio limit
  (five seconds on current hosts).
- The MP3 a sound was cut from is kept with it, so it can be cut again, unless
  the browser has no room for it. Sounds saved before 1.2.0 have only their clip.
- Downloads from a link are at most 2 MB, the relay proxy's own limit. They go
  through the instance's relay: the site sees the relay, not you, and the
  relay's operator can see which sound was asked for.
- Sound bytes live in IndexedDB and do not sync to paired devices.
- Imports, playback and deletion send no plugin updates, files or chat messages.
- Starting a sound stops your currently playing sound.

## Install

Add this repository to the instance and redeploy:

```text
PLUGIN_SOURCES=awful-org/awfully-awesome#<tag-or-sha>
```

The host must include the private local-card and call-audio plugin capabilities
introduced with the soundboard feature.

## Instance requirements

None for your own MP3s. For links the relay has to be allowed to
reach the sites, the first host for MyInstants and the other two for Tuna:

```text
PLUGIN_PROXY_HOSTS=www.myinstants.com,tuna.voicemod.net,content-storage.voicemod.net
```

The list is comma separated; add it to what is already there. Without a
site's hosts its links say they are not turned on, and which hosts are missing;
everything else works.
