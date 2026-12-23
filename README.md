# PowerView Gen 2 for Homebridge

Control your PowerView shades and scenes with Apple Home and Siri.

Requires a PowerView Gen 2 hub on your local network. This is an unofficial plugin and is not affiliated with Hunter Douglas.

## Installation

Linux x64 (glibc 2.34+) · Homebridge 2.6+ (2.x) · Node.js 26.5+ (26.x)

Search for `homebridge-powerview-gen2` under **Plugins** in Homebridge and select **Install**.

## Configuration

Enter your hub's IP address, or leave it empty to use `powerview-hub.local`. Save and restart Homebridge. Your shades and scenes appear automatically.

Roller, top-down/bottom-up, horizontal vane and vertical vane shades are supported. Only roller shades have been tested on real hardware.

### One switch for a whole room

Each scene appears as a button. You can combine an open scene and a close scene into a single On/Off switch that also shows whether any of its shades are open.

1. Restart Homebridge and find the shade and scene IDs in its log.
2. Add a **Scene switch** with the two scene IDs and the ID of every shade in them.

Both scenes must contain the same roller shades. The open scene can use partly open positions. The close scene must close every shade. A scene can belong to only one switch.

## How it behaves

- **Group commands:** when Home moves several roller shades to positions that exactly match a scene, the plugin runs that scene so they move together.
- **Quick presses:** PowerView motors stop when they get a new target while moving. The plugin sends the new target again so the shade continues to it. Presses that are still waiting are replaced by the latest one.
- **Real positions:** 25 seconds after a command, the plugin asks the shade where it is and keeps checking while it moves.
- **Problems:** if a shade repeatedly fails to answer, Home shows it as not responding until it answers again.

Changes made with a remote can take up to 15 minutes to appear, or longer for shades that aren't in a scene switch. Position checks use the shades' batteries. You can change how often they run under **Advanced**.
