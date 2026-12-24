# PowerView Gen 2 for Homebridge

Control PowerView shades and scenes with Apple Home and Siri. Group roller shades with a [room switch](#create-a-room-switch).

This plugin is unofficial and has no affiliation with Hunter Douglas.

## Requirements

- PowerView Gen 2 hub on the same local network as Homebridge
- Linux x64 with glibc 2.34 or later
- Homebridge 2.x, version 2.6 or later
- Node.js 26.x, version 26.5 or later

**Tested on real hardware** — Roller shades only.

**Supported but untested** — Top-down/bottom-up shades and shades with horizontal or vertical vanes.

## Add your shades to Apple Home

1. In the PowerView app, add your shades to the hub.
2. Check that each shade opens and closes in the app.
3. In Homebridge, open **Plugins**.
4. Search for `homebridge-powerview-gen2`.
5. Select **Install**.
6. Open the **PowerView Gen 2** settings.
7. If the plugin cannot find the hub, enter its IP address under **Hub address**. Select **Connect**.
8. When you see **Hub connected**, select **Save**.
9. Restart Homebridge.
10. In Apple Home, pair the **PowerView** bridge.

Your shades appear automatically. Each PowerView scene appears as a button.

## Create a room switch

**On** opens each shade to its set position. **Off** closes all selected shades fully. The switch shows **On** if any of them are open.

The plugin creates two scenes on the hub. You can also [use your own scenes](#use-your-own-scenes). The plugin never changes or deletes scenes you made.

1. In the plugin settings, select **New switch** under **Room switches**.
2. Select at least two roller shades.
3. Select **Continue**.
4. Under **Positions**, use each slider to set how far the shade opens.

   ![Position sliders set Office Left to 40% open and Den Door to 75% open.](docs/images/positions.png)

5. Select **Continue**.
6. Enter the switch name.
7. Check the **On** and **Off** positions.

   > **The shades move while the hub saves their positions.** They then return to their previous positions. This can take a few minutes.

   ![Movie Time opens two shades to 40% and 75%. Off closes both.](docs/images/review.png)

8. Select **Create switch**.
9. Wait for the shades to return.
10. Restart Homebridge.

### Edit or delete a room switch

- **Edit** moves only the shades whose positions you change.
- **Delete** removes the switch and its two scenes. The plugin keeps any scene you renamed in the PowerView app.

Restart Homebridge after you edit or delete a switch.

![Edit and Delete appear beside Movie Time. The Den switch uses existing scenes.](docs/images/room-switches.png)

## Use your own scenes

Use two scenes with exactly the same roller shades. Each scene needs at least two shades. One scene must open each shade at least partway. The other must close every shade fully.

1. Under **From your PowerView scenes**, select the group of shades.
2. Enter the switch name.
3. Under **On runs**, select the open scene.
4. Under **Off runs**, select the close scene.
5. Select **Save**.
6. Restart Homebridge.

## Position checks

Changes you make with a remote can take up to 15 minutes to appear in Apple Home. For shades outside a room switch, this can take longer.

A shade that misses a check keeps its last known position in Apple Home. It shows **No Response** if it stays silent for about six hours, or if it does not answer after being asked to move.

If a roller shade did not hear a command and is still where it was, the command is sent once more. The shade can then start up to about 90 seconds late. A newer command cancels this.

Each check uses power from the shade’s battery. To change the interval for room switches, open **Position checks**.
