# Dead Reckoning

A browser flight simulator set over the real terrain of the whole earth. Take off from any of five thousand real
airfields, or start in the air over any point on the map, and fly through storms, snow, fog and volumetric cloud.
There is no edge to the world: keep flying and the country keeps coming.

There are six aircraft, from a Cessna to an F-16 and a 737, two rockets that reach orbit and the Moon, and one
starship.

Play it at <https://flight.bluevista.dev>. [How to play](docs/PLAYING.md) has the controls.

## Run it locally

```bash
npm install
npm run dev
```

It needs an internet connection while it runs: terrain is streamed, not bundled.

[AGENTS.md](AGENTS.md) covers hosting your own copy and working on the code.

## Credits

The world is built from open data: elevation from Terrain Tiles on AWS, satellite imagery from Sentinel-2 cloudless
by EOX, airfields, roads and buildings from OpenStreetMap contributors by way of OpenFreeMap, OpenMapTiles and
Overture Maps, and more. The full list, with licenses, is in [docs/WORLD.md](docs/WORLD.md) and on the game's title
screen, and **must stay with any copy**.

The P-51, F-16 and 737 are FlightGear's models, under the GPL, version 2
([credits](public/models/CREDITS.md)). The [sounds](public/audio/CREDITS.md) and
[wall photographs](public/facades/CREDITS.md) are CC0.
