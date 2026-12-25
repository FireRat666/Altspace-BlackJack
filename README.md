# Blackjack

A synced multiplayer Blackjack table for up to 7 players. Made for **SideQuest / AltspaceVR** worlds, and it also works in **Banter**.

There is no server: players stay in sync through the space's shared state, and the game is plain static files served from <https://blackjack.firer.at>.

To try it, open <https://blackjack.firer.at> in Altspace or Banter.

## Features

- Hit, stand, double down and split (a 21 on a split hand is a plain 21, paid 1:1, not a blackjack)
- Chips and bets per player, starting from 1000 chips (and again if you lose them all)
- AI players (easy or hard) to fill the table
- A queue: anyone who joins during a round plays in the next one, or takes an AI player's seat when the table is full
- Disconnect handling
- If the host leaves, another player takes over as host after a few seconds, so timers and turns keep going
- Switches itself off when you are far from the table, and back on when you return
- An (i) button on the panel: who made the game, a link to its guide page, and a Donate button

## Add it to an Altspace world (snippet)

In a Creator SDK world, add an empty GameObject at the origin, click **Add Component > BS > Snippet** and type `blackjack`. Or paste this into `Assets/WebRoot/index.html`, between the snippet section comments:

```html
<!-- snippet section -->
<bs-snippet name="blackjack" title="Blackjack"
  description="Synced multiplayer Blackjack table with seats for up to 7 players."
  script="https://blackjack.firer.at/snippet.js"
  room=""
  position="0 0 3"
  rotation="0 0 0"
  cull-distance="20"
  sound-volume="0.4"
  sound-near="2.5"
  sound-far="10"
  debug="false">
  <bs-gizmo type="position" attribute="position"/>
  <bs-gizmo type="plane" attribute="position" size="3.6 3.6" rotation="90 0 0"/>
</bs-snippet>
<!-- end snippet section -->
```

- Each placement is its own game. Its sync id is `room`, or the placement's own id when `room` is empty. Give placements the same `room` to share one game.
- `position` and `rotation` are Unity world values. The other settings are listed under [Settings](#settings). An empty setting uses the default.
- The Scene-view gizmo shows the table footprint.
- Unity reads the snippet section as XML: quote every attribute, close every element, and write `&` as `&amp;`.

## Add it with a script tag

This works in an Altspace world's `Assets/WebRoot/index.html` (outside the snippet section) and in a Banter space's HTML:

```html
<script src="https://blackjack.firer.at/blackjack.js" position="0 0 2" rotation="0 180 0" instance="lobby-bj"></script>
```

For more than one table in a space, give each one its own `instance`:

```html
<script src="https://blackjack.firer.at/blackjack.js" instance="table1" position="-4 0 0"></script>
<script src="https://blackjack.firer.at/blackjack.js" instance="table2" position="4 0 0"></script>
```

## Settings

| Setting | Also accepted | Default | Description |
| :--- | :--- | :--- | :--- |
| `instance` |  | `blackjack_game` | Sync id. Tables with the same id share one game. In a snippet, use `room` instead. |
| `sound-volume` |  | `0.4` | Volume of the sound effects, from `0` to `1`, heard at full strength near the table. `0` turns them off. |
| `sound-near` |  | `2.5` | Distance in metres from the table within which the sounds play at full volume. |
| `sound-far` |  | `10` | Distance in metres at which the sounds have faded out completely, so people elsewhere in the world aren't disturbed. |
| `cull-distance` |  | `20` | Metres from the table beyond which the game switches itself off for you, so it costs nothing, and back on when you come within a metre less. The game keeps going meanwhile and is up to date when you return. `0` keeps it always on. |
| `position` |  | `0 0 2` | Table position (x y z). |
| `rotation` |  | `0 0 0` | Table rotation in degrees (x y z). |
| `debug` |  | `false` | `true` logs extra detail to the console. |

## How to play

1. Click **JOIN** to take a seat.
2. Set your bet with the buttons at your seat (10 at least). The host clicks **START** to deal, and can add AI players with **+ AI** and switch doubling and splitting on or off between rounds.
3. Everyone plays at the same time: hit, stand, double down or split. A round lasts 60 seconds, and anyone still playing then stands. A player who lets it run out twice in a row without a move leaves the table.
4. The dealer draws to 17 once everyone is done. A win pays 1:1 and a blackjack 3:2.

One player is the host. **CLAIM HOST** takes over when the host has left or isn't playing.

## Files

- `blackjack.js`: the game.
- `Assets/`: sounds.
- `snippet.js`, `snippet.html`: the Creator SDK snippet and its definition.
- `index.html`: a test page with a floor and the game.

## Credits

- Original Holograms Against Humanity for AltspaceVR: Derogatory, falkrons, schmidtec
- Ported to Banter: Shane
- Improved, fixed and ported from A-Frame: FireRat

The sounds come from the original Holograms Against Humanity project.

## License

GPL-3.0. See [LICENSE](LICENSE).
