# How to play

Pick an airfield (the list is grouped by state and province, then Mexico,
Central America and the Caribbean, then every other country; type a name, a
city, a state, a country or a code to search it), a weather system, a time of day and
whether to start on the runway or already in the air over the field, then
press Fly. Or press Map and click an airfield to start from it, or click
anywhere else on earth (the map can be moved and zoomed all the way round it) to drop a pin and press Fly from pin to start in
the air over that spot; the same works from the
map in flight (`M`). While a pin is set, the flight panel points the way to it:
an arrow, the heading to steer, the distance and the time at your present speed. `W`/`S` pitch, `A`/`D` roll, `Q`/`E` rudder, `R`/`F` faster and
slower; flaps, brakes and fuel take care of themselves. `C` switches between the
chase view and the cockpit (drag to look around, wheel to zoom). `G` hands the
aircraft to the autopilot, and `T` speeds time up: ×2, ×4, ×8, ×16, ×32, ×64,
then back to normal. `Esc` opens the menu.

`V` (or the weather chip at the top left) opens the Weather panel: choose a
weather system, how long the change takes and the time of day, and read what
the weather is doing where you are. In the chase view a flight panel along the
bottom shows speed, heading, attitude, altitude, climb, power, elapsed time
and wind.

## Aircraft

Six aircraft, chosen on the title screen or under Menu:

- **Cessna 172, 152 and 182**: piston singles, generated in code, with a
  modeled cabin and working instruments.
- **P-51D Mustang**: 1,500 horsepower and a tail wheel. Its cockpit is the
  1944 one: the K-14 gunsight on the coaming, the six flight instruments,
  manifold pressure and rpm (the airspeed dial is marked in miles an hour, as
  the real one is).
- **F-16**: with the power lever all the way forward the afterburner lights,
  and it goes supersonic. A head-up display over the nose (pitch ladder,
  flight path marker, airspeed, altitude, heading, g and Mach), two
  multifunction displays and the standby dials.
- **Boeing 737-800**: wants a runway of 1,500 m (the F-16 900 m, the P-51 550
  m); from a shorter one the flight starts in the air over the field. Flown
  from the left seat: primary flight display, navigation display (the map pin
  shows on it), engine display, standby instruments.

The last three are FlightGear's models and FlightGear's cockpits, converted
by `tools/ac2glb.py`, and are under the GNU General Public License, version 2
(see `public/models/CREDITS.md`). Their landing gear and flaps look after
themselves, the airbrakes of the jets open when the power lever is at idle,
and the jets leave contrails in air colder than about -38 °C (above roughly
28,000 feet on an ordinary day). The flight panel shows the Mach number for a
jet where it shows rpm for the others. `C` puts you in the seat: the needles,
drums, stick or yoke, throttle and pedals move with the flight, the screens
and the F-16's head-up display are drawn by the game, the panels light up as
it gets dark, and rain and frost gather on the canopy. A cockpit is fetched
when its aircraft is chosen (3.5 to 7.5 MB); the aircraft flies meanwhile.

## Rockets

Choose the Saturn V or Starship under Craft and the airfield gives way to a launch site (Kennedy's two
Apollo pads, Cape Canaveral, Starbase, Vandenberg, Wallops, Kodiak, and the world's others from Kourou to
Tanegashima: every one a place with real launch pads). Or
press Map, drop a pin anywhere on earth and press Launch from here: a pad is built on the spot. The weather
chosen is the weather the rocket climbs through.

`Space` lights the engines and lets go; after that it drops the stage. `G` is the autopilot, which flies the
whole climb to a circular orbit about 118 miles up and shuts the engines down. By hand: `W`/`S` lower and
raise the nose against the horizon, `A`/`D` swing it around the compass, `R`/`F` (or `Z`/`X`) set the thrust,
and `1`/`2`/`3` hold the attitude, the nose on the direction of travel, or the tail to it. There is no fuel
to run out. Between 15 and 22 miles up the game's world gives way to the view from space: the same
satellite picture on a globe, the weather you left as cloud below, the thin blue line of the air, the Moon
where the sky had it.

`L`, from a low orbit of the Earth, is the way to the Moon: it works out the burn, waits (with time run fast)
until the Moon is where it needs to be, burns, coasts for three days, trims the path as it nears the Moon and
brakes into a circular orbit about 95 miles above it. The plan is drawn on the map; touch any control to take
over. The Moon itself is NASA's: the Lunar Reconnaissance Orbiter's color mosaic and elevation.

A rocket is heard through the air it is in: a crackling roar on the pad (recordings of real launches), duller and
fainter as the air thins, a rumble through the structure in the onboard view (`C`) all the way to orbit. Coming
home, the air glows around the craft.

`K` in a Starship brings it back to the launch tower to be caught by the tower's two arms. Pressed before the
Ship is dropped, the Ship is let go to fly on and the booster comes home: a boostback burn, a fall engines
first, a landing burn, and it settles between the arms, which close under its catch pins. Pressed after, the Ship
comes back instead: it falls flat on its belly, steering with its flaps, lights its three sea-level engines,
flips upright and is caught the same way, hanging by the pins under its forward flaps. It works from within
about 280 miles of the tower; flown in by hand, upright and slow, the arms catch just the same.

`C` in a rocket goes from the chase view to the commander's seat (the Apollo console in the Saturn V, a flight
deck in Starship, the instruments live and the world through the windows) to a camera on the vehicle's skin,
and, while the vehicle is within sight of its pad, to a tracking camera a mile from it that follows the vehicle
through a long lens, the way launches and catches are filmed: drag walks the camera round the pad and up into
the air, the wheel is the lens.

`M` in a rocket is the orbit map: the path ahead, with its high and low points, drawn around the Earth, and
around the Moon for the part of it inside the Moon's pull. `.` and `,` run time faster and slower (up to
100,000 times, engines off, above the air). `N` picks a satellite to aim for: the ISS (whose orbit passes
over the launch site as the flight starts), Tiangong, Hubble, a Starlink train, GPS, a weather satellite.
Start can also be "In orbit of the Earth" or "In orbit of the Moon" to skip the climb. Coming back, the air
slows the craft, the ground is fetched again under wherever it comes down, and a rocket set down upright
and gently on its engines has landed.

## The starship Enterprise

Choose the U.S.S. Enterprise under Craft and Start says where the flight begins: in orbit of the Earth over
the place chosen (any airfield in the list: a starship needs no pad), low over that place in the game's own
weather, or already at the Moon or a planet. A pin on the map starts it low over that spot.

It flies like nothing else here: no fuel and no gravity, the ship goes where its bow points. `W`/`S` and
`A`/`D` point the bow, `Q`/`E` roll, and `R`/`F` (or `Z`/`X`) set the impulse engines. How fast those take the
ship depends on its height above the world below: a few hundred miles an hour among the hills, miles a second
in a low orbit, a quarter of the speed of light out between the planets. Near a world the ship follows its
curve and rights itself against the horizon, and it cannot be flown into the ground. `.` and `,` are the warp
factor, 1 to 9, at the speeds the factors always meant: the Moon in a little over a second at warp 1, Neptune
in ten seconds at warp 9. The ship winds up for a moment, then jumps; it comes out of warp by itself where a
world's neighborhood is in the way.

Left alone, the ship goes round the sun. By a world it goes with that world; out in the open it keeps the
velocity of the world it last left (the drives move the ship without changing that) and falls round the sun
on whatever orbit that makes from where it has got to. At thirty kilometers a second none of this shows in
flight: the chart draws the path.

`N` lays in a course (the Moon, a planet, the sun) and `G` engages: the helm turns the ship, goes round the
world it is leaving if that is in the way, jumps to warp, comes out on the destination's sunlit side and takes
up a standard orbit. `O` takes up a standard orbit of whatever is below. `C` goes from the chase view to the
captain's chair on the bridge to a camera left in the ship's path, watching it go by.

The bridge is the room itself, built in code (`src/space/bridge-enterprise.js`) after the television set: the
command seats, ops and conn in front of them, the wooden rail and the tactical console behind, the aft
stations along the back wall, the door alcoves, the luminous dome and its skylight. Its main viewer is an
opening onto the real view ahead, so what is in front of the ship is what the viewer shows, warp streaks
included; conn reads the ship's speed and what the helm is doing, ops the world it is at and the course laid
in. Officers sit at conn and ops and stand at tactical and two of the aft stations. Drag turns the head,
nearly all the way round. The sun's glare reaches the picture only when the sun is
in the viewer or the skylight.

`M` is the chart of the solar system: the same view pulled far back, with every planet's orbit drawn through
where the planet is, a dot and a name for each world and for the ship, and the course as a line. Drag turns
it, the wheel goes nearer and farther (all the way in to the world itself). It opens centered on the ship,
with the ship's own path round the sun drawn in green; `Tab` centers it on the destination, the sun, and the
ship again, and a click on a world's name lays in a course for it. The ship flies on while the
chart is open, so a trip at warp can be watched from above.

The planets are where they are this year, each turning about its real pole, so Saturn's rings tilt as they
do now. Their faces are Solar System Scope's maps (CC BY 4.0, made from NASA imagery); Jupiter and Saturn are
as flattened as they are; the rings throw their shadow on Saturn and Saturn its own across the rings. The
big moons are there to visit too: Io, Europa, Ganymede and Callisto round Jupiter, and Mimas, Enceladus,
Tethys, Dione, Rhea, Titan and Iapetus round Saturn, at their real distances and in their real times, each
keeping one face to its planet and wearing NASA's map of it (Titan wears only its haze). `N` offers the moons
of the planet the ship is at; any of them can be clicked on the chart. Come
down through the Earth's air anywhere and the country below is the game's own: its weather, its cities, its
hills. The Enterprise is modeled in code (`src/space/model-enterprise.js`); the design is Paramount's, and
this is a fan's rendition of it.

Its sound is made of recordings of real machines (CC0, credited in `public/audio/CREDITS.md`): the drone of
refrigeration plant for the ship's own hum, an industrial turbine for the impulse engines, a power transformer
for the warp field, an electric train's motor climbing for the wind-up, and a returning rocket's sonic boom
for the jump. It is heard as the crew hears it, from inside, in every view.

## Graphics

Graphics is "Automatic" unless you choose a tier in the menu. The first guess
comes from the name of the graphics card (`src/render/autoquality.js`); in
flight the picture's resolution follows the frame rate first
(`src/render/dynres.js`), and when it has given all it can and frames still
come late the tier itself steps down (High, Medium, Low), which trims the
clouds, the post-processing, the shadows and how far the buildings reach. With
frame rate to spare for a while it steps up again, though not back to a tier
that has already proved too much in that session. The tier it settles on is
remembered for the next start.
