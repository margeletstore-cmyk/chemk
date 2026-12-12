# CHEMK STRIKE online setup

The game uses Supabase Realtime for matchmaking, presence, and live player updates. `Запустить игру.bat` starts a local PowerShell HTTP server and offers the installed Edge, Chrome, and Firefox browsers (or the system default) to open the game at `http://127.0.0.1:8000` or the next available port. Keep the console window open while playing; press Ctrl+C there to stop the server. This local server only serves the game files on that computer; it is not the online matchmaking server. PowerShell and internet access are required, but Python and administrator rights are not.

## Supabase configuration

`code/supabase-config.js` contains the project's URL and **publishable** key. The URL must be the project root (for example, `https://project-id.supabase.co`), not the `/rest/v1/` API path. The browser key is public by design. Never put a `service_role` or secret key in this file.

The online mode uses public Realtime channels and does not require a database table or SQL migration. A separate site-presence channel shows current visitors in the friends sidebar; it displays their saved game nickname (or "Игрок" if they have not set one). This is a visitor list, not a friend/account system.

## Publish the game

1. Keep `index.html` inside `code/`; keep `img`, `maps`, `models`, and `sounds` beside the `code/` folder.
2. Upload the complete game folder to a static HTTPS host, for example Cloudflare Pages Direct Upload.
3. Open the published site URL. Players choose **Играть → Онлайн → Найти матч**. The map loads before the team-selection screen appears; then choose **Террористы** or **Спецназ**. The room supports up to 8 players (4 per team), and each player respawns on their selected team's side. A first-time player is prompted to save a nickname, which is also used in the online visitor list.

The 10-minute match clock is synchronized by the current match leader through Realtime updates. When it expires, the same connected players and teams continue in a fresh match generation with reset scores and timer. The compatibility room code remains `MATCH2`, so older builds can still enter the same Realtime room; older builds do not understand the synchronized clock or match-rotation event. The live visitor list remains visible during gameplay. This project has no dedicated game-server process: the match generation is coordinated by a connected client, and Supabase Presence removes players automatically when they disconnect. When the room has no connected players, there is no active match instance left to keep running.

For local play, keep the server window open while the game is running. The online mode still connects through Supabase. A published HTTPS link is the easiest way to share the game with other computers.
