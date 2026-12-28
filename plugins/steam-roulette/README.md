# Steam roulette

Everyone links their Steam library; the card finds the games you all own,
keeps the multiplayer ones by default, and one spin picks one. First spin
wins, and everyone's reel lands on the same game.

## Usage

```
/steam
```

Each member pastes their Steam profile (full url, vanity name, or id64)
into the card and hits Link - "Open your profile" lands on your own, so you
can copy the address. With two or more libraries linked the card shows the
games in the pot and a Spin button. Linked the wrong profile? The x on your
own name takes it out again.

"Multiplayer" (co-op, online pvp, mmo) is on by default; turn it off to spin
over every shared game. A game Steam says nothing about stays out; one that
could not be looked up stays in.

Steam profiles must have **game details set to public**
(Steam > Profile > Privacy settings) or the library comes back empty.

## Install

Add this repo to the instance and redeploy:

```
PLUGIN_SOURCES=awful-org/awfully-awesome
```

## Instance requirements

The card talks to Steam through the instance relay's plugin proxy, so the
operator must set on the relay:

```
PLUGIN_PROXY_HOSTS=api.steampowered.com
PLUGIN_PROXY_SECRETS=STEAM@api.steampowered.com?key=<steam web api key>
```

The older `STEAM@api.steampowered.com=<key>` form no longer works: the relay
ignores it and the card says the instance is not set up. Versions before
1.2.0 also needed `store.steampowered.com`; this one does not.

Get a key at https://steamcommunity.com/dev/apikey (any domain value
works). Without these the card says the instance is not set up instead of
failing silently.

## Privacy notes

- Linked libraries travel to the room as plugin updates - everyone in the
  room can see which appids you own.
- The relay operator can see which Steam profiles get looked up (the proxy
  brokers the fetch a browser cannot make itself). The API key never
  reaches clients.
- Game pictures load from Steam's own servers in the browser of everyone who
  has the card on screen.
