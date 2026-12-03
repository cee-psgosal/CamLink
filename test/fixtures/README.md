# ONVIF XML fixtures

The top-level `*.xml` files are **hand-built** from the ONVIF Core/Media WSDLs, using the facts
verified on the CP Plus E31Q (profile tokens `PROFILE_459789929` / `PROFILE_459789931`,
RTSP on port 5543, `.../live/channel0|1`). The camera was offline when this project was written,
so they were not recorded from the device. Tests check specific values against them.

`recorded/` (created by `npm run record-fixtures`) holds real camera responses. When present, a
test parses every file in it so firmware quirks show up as failures. Review recorded files before
committing — they include the serial number and the RTSP path token.
