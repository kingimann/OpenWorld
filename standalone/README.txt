OpenWorld dedicated server {VERSION}
====================================

This is the OpenWorld server on its own: no game, no Node.js needed. Leave it
running on a PC or a VPS and it shows up in everyone's in-game server list.
Manage it from your browser with the dashboard.

WINDOWS
  1. Unzip this folder anywhere (for example Documents\OpenWorld Server).
  2. Double-click "OpenWorld Server.exe". It runs in the background with an
     icon next to the clock, starts with Windows, and opens the dashboard.
  3. In the dashboard (Settings), set the server name and your OpenWorld
     username as owner.
  4. Forward TCP port 10000 on your router to this PC, and allow the server
     through Windows Firewall when it asks.
  Right-click the tray icon to open the dashboard, see the log, restart, turn
  "Start with Windows" on or off, or quit. Settings and saves are in
  %LOCALAPPDATA%\OpenWorld Server.

LINUX / VPS
  Easiest, as root:  sudo ./install.sh
  It installs the server as the "openworld" service (starts on boot, restarts
  if it stops), opens the port and prints the dashboard address and key.
  Or just run it:  ./openworld-server   (settings and saves go to ./data)

THE DASHBOARD
  http://<server address>:10000/admin
  The key is printed when the server starts and kept in data/admin-token.
  The tray app signs you in by itself.

Players join from the server list, or by typing the address (for example
203.0.113.5) into the "Code / IP" box. The public address is found
automatically; change it in Settings if players connect another way.

More: https://github.com/kingimann/openworld/blob/main/DEDICATED.md
