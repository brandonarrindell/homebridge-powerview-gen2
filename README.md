# PowerView Gen 2 for Homebridge

Control your PowerView shades and scenes with Apple Home and Siri.

Requires a PowerView Gen 2 hub on your local network. This is an unofficial plugin and is not affiliated with Hunter Douglas.

## Before you start

Set these up in the PowerView app first:

1. Connect the hub to the same network as Homebridge.
2. Add your shades and check that each one opens and closes from the app.
3. Create the scenes you want to use. Each one appears in Apple Home as a button.

To control a room with one On/Off switch, create **two scenes for the same shades**:

| Scene | Example | Shade positions |
| --- | --- | --- |
| Open | Open Living Room | Every shade at least partly open |
| Close | Close Living Room | Every shade fully closed |

- Include exactly the same shades in both scenes. If one is missing from either scene, the switch isn't offered.
- Use two or more roller shades. Other shade types can't be part of a room switch.
- Fully close every shade in the close scene. Even 1% open doesn't count as closed.

## Installation

Linux x64 (glibc 2.34+) · Homebridge 2.6+ (2.x) · Node.js 26.5+ (26.x)

Search for `homebridge-powerview-gen2` under **Plugins** in Homebridge and select **Install**.

## Configuration

Open the plugin's settings. It finds your hub on the network, or asks for its IP address. Select **Save** and restart Homebridge, then pair the **PowerView** bridge in Apple Home. Your shades and scenes appear automatically.

Roller, top-down/bottom-up, horizontal vane and vertical vane shades are supported. Only roller shades have been tested on real hardware.

### One switch for a whole room

Each scene appears as a button. Under **Room switches**, you can turn an open scene and a close scene into a single On/Off switch that also shows whether any of its shades are open. Tick a group of shades, name the switch and choose its scenes.

If a room is missing, check its scenes against [Before you start](#before-you-start), then select **Refresh**.

## How it behaves

- **Group commands:** when Home moves several roller shades to positions that exactly match a scene, the plugin runs that scene so they move together.
- **Quick presses:** PowerView motors stop when they get a new target while moving. The plugin sends the new target again so the shade continues to it. Presses that are still waiting are replaced by the latest one.
- **Real positions:** 25 seconds after a command, the plugin asks the shade where it is and keeps checking while it moves.
- **Problems:** if a shade repeatedly fails to answer, Home shows it as not responding until it answers again.

Changes made with a remote can take up to 15 minutes to appear, or longer for shades that aren't in a room switch. Position checks use the shades' batteries. You can change how often they run under **Position checks**.
