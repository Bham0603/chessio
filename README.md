<div align="center">

<img src="icons/icon128.png" width="72" alt="Chessio icon">

# Chessio 2.0

**A Chrome companion for chess analysis, game review, and practice.**

![Version 2.0.0](https://img.shields.io/badge/Chessio-2.0.0-9B72CF?style=flat-square)
![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)
![Stockfish 18 Lite](https://img.shields.io/badge/Stockfish-18%20Lite-769656?style=flat-square)
![Local engine analysis](https://img.shields.io/badge/Analysis-Local-168C82?style=flat-square)

[See the screenshots](#screenshots) · [Explore engine modes](#engine-modes) · [Download Chessio 2.0](https://github.com/Bham0603/chessio/releases/tag/v2.0.0)

</div>

Chessio brings a mini-board, an evaluation bar, and suggested moves to Chess.com and Lichess. Review a finished game, explore a position, or revisit a saved match. Engine analysis runs locally in Chrome.

## Screenshots

<table>
  <tr>
    <th width="33%">♟ Live</th>
    <th width="33%">📊 Analysis</th>
    <th width="33%">📚 History</th>
  </tr>
  <tr>
    <td valign="top"><a href="docs/screenshots/live.png"><img src="docs/screenshots/live.png" alt="Chessio Live workspace with a mini-board, evaluation bar, and move arrows"></a></td>
    <td valign="top"><a href="docs/screenshots/analysis.png"><img src="docs/screenshots/analysis.png" alt="Chessio Analysis workspace showing a completed game review"></a></td>
    <td valign="top"><a href="docs/screenshots/history.png"><img src="docs/screenshots/history.png" alt="Chessio History workspace with a saved practice game"></a></td>
  </tr>
  <tr>
    <td>Read the position and compare suggested moves.</td>
    <td>Review the evaluation graph, accuracy, and move classifications.</td>
    <td>Find a saved game and reopen it for analysis.</td>
  </tr>
</table>

Click any screenshot for the full-size view. The captures use a sample game.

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
