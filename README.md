# Chessio 2.0

Chessio is a Chrome extension for reviewing games and studying positions from Chess.com and Lichess. It includes a mini-board, an evaluation bar that follows board orientation, and arrows for suggested moves. Engine analysis runs locally.

[Download Chessio 2.0](https://github.com/Bham0603/chessio/releases/tag/v2.0.0)

## Install

1. Download **Source code (zip)** from the release and extract it.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
4. Open or refresh a Chess.com or Lichess analysis page. Click the Chessio toolbar icon if the panel is hidden.

## Engine modes

| Mode | What it does |
| --- | --- |
| **Engine** | Uses bundled Stockfish 18 Lite. Engine is selected when a page opens. Adjust search depth and strength in settings. |
| **Human** | Uses Stockfish evaluations to select human-like moves across a modeled 400–2400 Lichess rating range. Optional blunder protection favors safer moves. |
| **Neural** | Runs Chessio’s local V2-C model with 50, 500, or 1,500 ms of thinking time. V1 is available as a fallback. |

Engine and Human save separate choices for **Balanced, Aggressive, Defensive, Positional, Tactical, and Risky**. Balanced Engine uses Stockfish’s top move. Other Engine styles favor alternatives when their evaluations are close. Strength settings are approximate, and Neural thinking time has no Elo target.

## Review and practice

- **Live** shows the current position, candidate moves, threats, and local coach explanations.
- **Analysis** accepts PGN or FEN. Explore variations, scan a completed game, and review evaluations, move classifications, accuracy for both sides, and estimated game ratings.
- **History** stores games locally and lets you reopen them for review.
- **Training** includes puzzles and blindfold drills. The mini-board supports manual variation practice.

Accuracy, move classifications, and game ratings are Chessio’s own estimates. If a site does not expose its full move history, export the PGN and paste it into Chessio.

## Fair play and credits

Use Chessio for post-game analysis, practice, and positions where engine assistance is allowed. Follow the site’s rules. [Chess.com Fair Play](https://www.chess.com/legal/fair-play) · [Lichess Fair Play](https://lichess.org/page/fair-play)

Chessio bundles Stockfish.js 18 Lite, licensed under GNU GPL v3. [Stockfish.js source and license](https://github.com/nmrugg/stockfish.js) · [Stockfish project](https://github.com/official-stockfish/Stockfish)
