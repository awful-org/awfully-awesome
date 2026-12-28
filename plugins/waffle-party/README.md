# Waffle Party

Create a shared queue with `/play` followed by a YouTube video or playlist URL.
Everyone who joins the party hears the same selected track and can use its
room-wide controls.

## Use

Start a party with either URL type:

```text
/play https://youtu.be/VIDEO_ID
/play https://www.youtube.com/playlist?list=PLAYLIST_ID
```

While you are watching a party, `/play` adds the video or playlist to that
party's queue instead of starting a new one. Someone who is not in a party
starts one, as above.

Open the queue to add more video or playlist URLs. Party members can select a
track, remove it, go to the previous or next track, seek, pause/play,
adjust the local volume, and cycle looping between off, one track, and the
entire queue. At the final track, next restarts it in track-loop mode and wraps
to the first track in queue-loop mode. The queue shows each video's
thumbnail and title, highlights the one playing, and scrolls when it is long. Playback and queue actions use
the same icon controls as an in-call player; YouTube's embedded controls are
intentionally blocked so only synchronized Waffle controls can affect a party.

The host can disband the party. A participant may join only one Waffle Party in
the same room at a time; refreshing, leaving, or closing the call tile with the
card off screen removes that participant. Someone who drops out has 15 seconds
to come back before they are taken off the party; if it is the host, the party
closes. In a call, the party has a tile while someone in it is in the call, and
the host can disband it from the tile's right-click menu. A party its host left
behind with nobody in it closes when they next join a call.

Volume is a per-listener browser preference stored under
`awful:plugin:waffle-party:audio_prefs`; it is never sent to the room. A new
party starts playing when it has a selected track, and a listener joining an
active party is synchronized to the live selected track, position, and playing
state. Browser autoplay policy can still require that listener to press Play.

After closing a populated party, its creator can use **Start again** on
only their latest closed party in that room, provided they are not already in
another active party. It opens a new party with the same queue and selected
track, without carrying members or activity forward.

## Playlists

Playlist URLs do not require an API key: the party host's embedded player reads
the playlist and shares up to 200 video IDs with the room, 100 at a time. The
card shows `Reading playlist…` while YouTube is resolving it and
then reports batch progress.

## Install

Add this repository to `PLUGIN_SOURCES` and redeploy:

```text
PLUGIN_SOURCES=awful-org/awfully-awesome#<tag-or-sha>
```

## Requirements

None. The plugin uses the official visible YouTube embed in each participant's
browser and needs no API key or relay configuration.

Privacy note: track titles resolve through YouTube's public oEmbed endpoint
from each participant's browser, so YouTube sees participants' IPs for queued
titles - the same party the embedded player itself already talks to during
playback.

It does not extract audio, inject music into voice calls, search YouTube, or
promise frame-accurate synchronization. Browser autoplay rules can require each
participant to press Play once.
