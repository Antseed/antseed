# @antseed/provider-runware-video

Relays video generation requests to Runware's Seedance and Kling models through Runware's [task API](https://runware.ai/docs/models-api/task-polling). Buyers send fal's request fields for the same models, so a service moved from fal keeps its options.

## Configuration

```bash
export RUNWARE_VIDEO_API_KEY=<seller-runware-key>
antseed config seller add-provider runware --plugin runware-video
```

`add-provider` installs the plugin.

- `RUNWARE_VIDEO_API_KEY`: Runware API key, sent as `Authorization: Bearer <key>`
- `RUNWARE_VIDEO_BASE_URL`: optional, defaults to `https://api.runware.ai` (the plugin adds `/v1`)
- `RUNWARE_VIDEO_MIN_BALANCE_USD`: optional, default `0`. The services stop being advertised when the Runware balance is at or below it
- `ANTSEED_ALLOWED_SERVICES`: service IDs (64 characters at most)
- `ANTSEED_SERVICE_ALIAS_MAP_JSON`: service ID to Runware model (AIR) when they differ (`upstreamModel` in the seller config)
- `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON`: `fal-video` pricing using `video_seconds` (and `video_generations` for reference videos)
- `ANTSEED_SERVICE_CAPABILITIES_JSON`: optional video options to advertise
- `ANTSEED_MAX_VIDEO_DOWNLOADS`: optional, default `6`. Finished videos streamed to buyers at the same time; a download past the limit gets HTTP 429 `video_download_busy` with `Retry-After`, and the buyer tries again

Each service must map to one of these Runware models, or the seller refuses to start:

| Runware model (AIR) | Resolutions | Aspect ratios |
| --- | --- | --- |
| `bytedance:seedance@2.5` | 480p, 720p, 1080p, 4k | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 (auto only with a start image) |
| `bytedance:seedance@2.0` | 480p, 720p, 1080p, 4k | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 |
| `bytedance:seedance@2.0-fast` | 480p, 720p | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 |
| `klingai:kling-video@3-standard` | 720p | 16:9, 1:1, 9:16 (the start image's own with one) |
| `klingai:kling-video@3-pro` | 1080p | 16:9, 1:1, 9:16 (the start image's own with one) |

Each seller health sweep reads the account balance with Runware's free `accountManagement` task. A create refused for lack of credit is answered `402 upstream_out_of_credit`.

## Requests

The plugin serves the `fal-video` protocol, Antseed's queue paths for video, so buyers, gateways and the desktop app use it unchanged:

| Antseed path | Runware call |
| --- | --- |
| `POST /fal/v1/video/queue` | a `videoInference` task with `deliveryMethod: async`; returns `{model, request_id, status}`, where `request_id` is the task UUID |
| `POST /fal/v1/video/retrieve` with `{model, request_id}` | a `getResponse` task, then the result's `videoURL` |

Inline (`data:`) videos and audio are stored in the seller's Runware account first (`mediaStorage`, at most three at a time across all creates), because Runware takes those only as a URL or a stored UUID. They are deleted once the job is delivered or fails, once a job is abandoned past its deadline, or right away when the create is refused. Images can be public URLs or inline `data:image/...;base64` URLs.

Accepted jobs and the inputs each one stored are saved in the seller's data directory (set through `ANTSEED_DATA_DIR`, which `antseed seller start` passes automatically), one file per Runware account named `runware-video-jobs-<account>.json`, where `<account>` is a short hash of the base URL and key, never the key itself. Providers that share an account merge their jobs into that file, so deletes survive a restart. An input stays listed until Runware confirms it deleted (or no longer knows it), and failed deletes are retried every 10 minutes. A finished job is remembered for 24 hours. Only finished or expired jobs with nothing left to delete are ever forgotten; when 10,000 jobs are still in progress, new creates are answered `429 too_many_video_jobs` before any upload or payment.

Runware answers `processing` for a task it does not know, so the plugin polls only jobs it accepted (any other `request_id` gets `404 resource_not_found`), and a job still queued or processing 60 minutes after it was accepted is reported `FAILED`, which releases its payment channel. An accepted job Runware reports as not found is `FAILED` too. A temporary error, an account error or an unreadable answer leaves the job open.

### Seedance fields

| Request field | Runware field |
| --- | --- |
| `prompt` | `positivePrompt` |
| `start_image_url`, `image_url` / `end_image_url` | first / last of `inputs.frameImages` |
| `image_urls`, `reference_image_urls` | `inputs.referenceImages` |
| `video_urls`, `reference_video_urls` | `inputs.referenceVideos`; with `task: editing` or `extension`, the one source in `inputs.video` and `settings.operation` |
| `audio_urls`, `reference_audio_urls` | `inputs.referenceAudios` |
| `duration` | `duration` (`auto` for an edit, whose length follows its source) |
| `resolution`, `aspect_ratio` | `width` and `height` from the model's size table (16:9 for `auto`), or `resolution` beside a start image or a source video |
| `generate_audio`, `audio` | `settings.audio` (Runware's default is on, like fal's) |
| `draft` | `settings.draft` (Seedance 2.5, 480p only) |
| `seed` | `seed` (Seedance 2.5) |
| `bitrate_mode: high` | `outputQuality: 99` |

### Kling fields

| Request field | Runware field |
| --- | --- |
| `prompt` | `positivePrompt`, with `@Element1` written as `<<<element_1>>>` |
| `multi_prompt` | `providerSettings.klingai.multiPrompt` (shot durations must add up to `duration`) |
| `negative_prompt` | `negativePrompt` |
| `start_image_url`, `image_url` / `end_image_url` | first / last of `inputs.frameImages` |
| `elements` (`frontal_image_url` and `reference_image_urls`, or `video_url`) | `inputs.elements`, named `element_1`, `element_2`, ... (a start image is required) |
| `shot_type: intelligent` | `providerSettings.klingai.shotType: intelligence` |
| `generate_audio`, `audio` | `providerSettings.klingai.sound`: on unless the create sets `false`, like fal |
| `aspect_ratio`, `duration` | `width` and `height`, `duration` |

Fields Runware has no equivalent for are not sent: `cfg_scale`, `enable_safety_checker`, `return_last_frame`, `end_user_id`.

### Refused before payment

A reference video, edit or extension (anything in `video_urls` or `reference_video_urls`) is answered `400 unsupported_video_input` when the service's pricing has no `reference_video: "true"` component whose every match applies to the create, because Runware bills the input video's seconds on top of the output. The others are answered `422 invalid_video_request`, all without calling Runware:

- a create without `duration`, which the buyer pays for
- a create without `resolution` when the service is priced by resolution (billing prices the resolution a create names, so the model's default would match no price), and a resolution not spelled as the model lists it (`720p`, `4k`, never `720P`)
- `video_url` and `audio_url`: a bare source would be billed on top of the output without a price; Seedance sources go in `video_urls`
- an `output_format` other than `mp4`, or `codec: H265`: only an MP4 counts as delivered, so another container would never be paid for
- a Seedance 2.5 start image with an `aspect_ratio` other than `auto` (the video keeps the image's ratio), and an aspect ratio with editing or extension
- `task: editing` with a source that is not an inline MP4 whose length in whole seconds, rounded down, is `duration`: the edit is as long as its source
- frame images together with reference images, videos or audio, and an end image without a start image
- more references than the model takes: Seedance 2.5 up to 30 images, 10 videos and 10 audio files; Seedance 2.0 and 2.0 Fast up to 9, 3 and 3

### Pricing

Seedance bills by pixels per second, so a ratio larger than 16:9 at the same resolution (4:3, 21:9) costs a little more: price each resolution at its largest size. Reference audio, Kling elements, multi-prompt and shot type add nothing. Reference videos, edits and extensions are billed on the input video's seconds as well as the output's, at about half Runware's video-to-video rate per second each; Runware caps the input at 30 seconds (15.2 on Seedance 2.0), so add a flat `video_generations` component matched on `reference_video: "true"` for that cap, on top of the per-second price.

Kling bills 1.5 times with sound. Sound is on unless the create turns it off, and a create that leaves `generate_audio` out has no `audio` billing attribute, so price Kling at the with-sound rate.

```json
{
  "fal-video": {
    "version": 1,
    "components": [
      { "unit": "video_seconds", "priceUsd": 0.1251, "match": { "resolution": "480p" } },
      { "unit": "video_seconds", "priceUsd": 0.2697, "match": { "resolution": "720p" } },
      { "unit": "video_generations", "priceUsd": 0 },
      { "unit": "video_generations", "priceUsd": 2.37, "match": { "resolution": "480p", "reference_video": "true" } },
      { "unit": "video_generations", "priceUsd": 5.13, "match": { "resolution": "720p", "reference_video": "true" } }
    ]
  }
}
```

The flat reference-video charge covers Runware's cost at its input cap; keep it, rather than lowering it to fit a buyer's limit. With it, a 5-second 480p create with a reference video costs $2.9955 (5 × $0.1251 + $2.37), within a buyer's default `buyer.maxVideoRequestUsdc` of $5. A 5-second 720p one costs $6.4785 (5 × $0.2697 + $5.13), so only buyers who raised that limit can buy the 720p tier and above.
