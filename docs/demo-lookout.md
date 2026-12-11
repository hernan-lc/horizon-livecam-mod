# The Lookout: camera demo

The video recreates the framing of Horizon's
[lookout screenshot](https://github.com/horizon-rust/horizon/blob/11cd4438f756aa5ed1fb90802dfde0cf7a9e38be/docs/media/brand/README.md#the-readme-screenshot)
in a fresh Minecraft 26.3 world. It uses seed `4815162342` and a rebuilt
lookout near `311 125 603`. The diamond-armored stand and creeper are
newly staged; the original save and actors aren't included.

| Time | Shot | Studio project |
|---|---|---|
| 0:00–0:05 | Slow drift past the lookout | [01-lookout.json](examples/lookout/01-lookout.json) |
| 0:05–0:10 | Lift and reveal of the village | [02-village-reveal.json](examples/lookout/02-village-reveal.json) |

Each JSON holds one five-second path with 25 poses. Open a file or paste
its raw JSON into **Project JSON** in [Studio](studio.md#frame-play-and-save). Save your
current project first and import the two shots separately. They are tied
to the demo world's coordinates; in other worlds, check framing and
terrain before playback. The cut between shots is in the video, not in
either project.

![Opening frame: a diamond-armored stand and a creeper at the lookout above a village](media/lookout.webp)

[Watch the video in the README](../README.md#demo-the-lookout)

## What was verified

The video contains 240 frames from native Vulkan rendering in Horizon
Nightly `f1bb66f` (2026-11-22), encoded to H.264. The camera was driven by
the native client in single-player. The two JSON files were also imported
into Studio and sent as matching path requests to a test API fixture.
This demo does not verify a live Studio-to-mod server connection, actor
animation, or audio. For actual server tests, see the
[validation matrix](validation-matrix.md).
