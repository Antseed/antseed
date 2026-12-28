# @antseed/provider-runware-video

Relays video generation requests to Runware's Seedance and Kling models through Runware's [task API](https://runware.ai/docs/models-api/task-polling). Buyers send fal's request fields for the same models. The plugin translates the subset of them listed under [Seedance fields](#seedance-fields) and [Kling fields](#kling-fields); a service moved from fal keeps those options, while a few fal fields are not sent and a few creates are [refused before payment](#refused-before-payment).

## Configuration

```bash
export RUNWARE_VIDEO_API_KEY='replace-with-your-runware-key'
antseed config seller add-provider runware --plugin runware-video
antseed config seller add-service runware bytedance/seedance-2.5/text-to-video \
  --upstream bytedance:seedance@2.5 \
  --unit-billing-models '{"fal-video":{"version":1,"components":[{"unit":"video_seconds","priceUsd":0.27,"match":{"resolution":"720p"}}]}}'
```

`add-provider` installs the plugin, and the seller starts only once the provider has a service. Each service needs `--upstream` set to one of the Runware models below (or a service ID that is one) and `fal-video` unit pricing; see [Pricing](#pricing) for the full set of components a service needs.

The CLI turns the seller config into these plugin settings; set the first three yourself, as environment variables:

- `RUNWARE_VIDEO_API_KEY`: Runware API key, sent as `Authorization: Bearer <key>`
- `RUNWARE_VIDEO_BASE_URL`: optional, defaults to `https://api.runware.ai` (the plugin adds `/v1`). It must use https (plain http only for localhost), without credentials, query or fragment, since the seller key and buyer media go to it.
- `RUNWARE_VIDEO_MIN_BALANCE_USD`: optional, default `0`. The services stop being advertised when the Runware balance is at or below it
- `ANTSEED_ALLOWED_SERVICES`: the provider's service IDs (64 characters at most, no commas, no leading or trailing spaces, none differing from another only by case), from the seller config. A video service is offered by one provider of the seller: two Runware providers offering the same service ID can't be started together (start one with `--provider`)
- `ANTSEED_SERVICE_ALIAS_MAP_JSON`: service ID to Runware model (AIR) when they differ, from each service's `upstreamModel`; set in the seller's environment only for a provider whose services set none
- `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON`: `fal-video` pricing using `video_seconds` (and `video_generations` for reference videos), from each service's `unitBillingModels`, or the seller's environment
- `ANTSEED_SERVICE_CAPABILITIES_JSON`: optional video options to advertise, from each service's `capabilities`
- `ANTSEED_MAX_VIDEO_DOWNLOADS`: optional, default `6`. Finished videos streamed to buyers at the same time; a download past the limit gets HTTP 429 `video_download_busy` with `Retry-After`, and the buyer tries again
- `ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES`: optional, default `536870912` (512 MiB; allowed range `1` to `4294967295`). Maximum finished video file size in bytes streamed to a buyer; larger files answer HTTP 413 `video_too_large`

Each service must map to one of these Runware models, or the seller refuses to start:

| Runware model (AIR) | Resolutions | Aspect ratios |
| --- | --- | --- |
| `bytedance:seedance@2.5` | 480p, 720p, 1080p, 4k | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 (with a start image: auto or none) |
| `bytedance:seedance@2.0` | 480p, 720p, 1080p, 4k | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 |
| `bytedance:seedance@2.0-fast` | 480p, 720p | auto, 16:9, 4:3, 1:1, 3:4, 9:16, 21:9 |
| `klingai:kling-video@3-standard` | 720p | auto, 16:9, 1:1, 9:16 (with a start image: auto or none) |
| `klingai:kling-video@3-pro` | 1080p | auto, 16:9, 1:1, 9:16 (with a start image: auto or none) |

With neither a start image nor a source video to edit or extend, `auto` and no ratio both make 16:9, unless the price depends on the aspect ratio at the create's other options, which then needs one named. A source video keeps its own ratio, and so does a start image, except on Seedance 2.0 and 2.0 Fast, which take a concrete ratio beside one. A seller can price `aspect_ratio: "auto"` itself for creates whose ratio follows their image or source.

The seller config commands, the dashboard and `antseed seller setup` refuse to save what the plugin would not start on: a model it doesn't serve, a service ID it can't take, or a base URL it won't send its key to. A video service another Runware provider of the seller offers already is a warning from the CLI and the wizard, since `--provider` may start either alone, and refused by the dashboard when the seller starts both.

Each seller health sweep reads the account balance with Runware's free `accountManagement` task. A refused key (HTTP 401, or Runware's `invalidApiKey` code) marks the services unavailable; a bare 403, which an edge in front of Runware may answer, counts as an unclear check. A create refused for lack of credit is answered `402 upstream_out_of_credit`, and one whose key Runware refuses (HTTP 401, read from its status alone, or `invalidApiKey` in any error entry at any status) a bare `401`, which the seller shows the buyer as its upstream being unavailable.

## Requests

The plugin serves the `fal-video` protocol, Antseed's queue paths for video, so buyers, gateways and the desktop app use it unchanged:

| Antseed path | Runware call |
| --- | --- |
| `POST /fal/v1/video/queue` | a `videoInference` task with `deliveryMethod: async`; returns `{model, request_id, status}` |
| `POST /fal/v1/video/retrieve` with `{model, request_id}` | a `getResponse` task, then the result's `videoURL`, fetched without the seller key and only from Runware's own hosts (`*.runware.ai`) |

### What a retrieve answers

A `request_id` is the Runware task UUID followed by the time the job was accepted, a tag of the service that accepted it and a tag of the Runware key that submitted it (a hash that doesn't name the key). The seller lets a buyer fetch only the jobs it accepted for that buyer, and the plugin serves a job only under that service.

- **The video** (streamed as an MP4) once Runware reports the task done. The result link is fetched without the seller key, only from Runware's own hosts, and only once a download slot is free (a busy seller answers `video_download_busy`).
- **`FAILED`** for a task Runware reports failed: an error that names the task with `status: "error"` and a code other than a rate limit, a temporary error or an account error (such as a moderation refusal, or `timeoutProvider`, a model provider that never answered). It releases the job's payment channel.
- **`FAILED` at the deadline**: Runware answers `processing` for a task it does not know, so from 60 minutes after acceptance no new retrieve is admitted and a poll reports the job failed without asking Runware, whatever it would report, success included (a delivery after the channel closed could not be paid for). A retrieve admitted before then may still finish polling and start or finish its download after it.
- **`IN_PROGRESS` instead of ending the job** while another retrieve is sending its video, and for a minute after it sent it in full (the seller charges a delivery after its retrieve returns). This does not serialize retrieves: one that finds the video before the deadline downloads it too.
- **A retryable error, the job left open**, for anything else: a poll answered 401, 403, 408, 429 or 5xx (read by its status as soon as it arrives), a bare HTTP 404 or other error status, an error without the task or without that status, a rate limit, an account error, an unreadable answer, a result link that answers 404 or 410 (the buyer polls again for a fresh one), and one on a host other than Runware's, which is never contacted.

After the seller switches to another Runware key or provider, a job taken by the old account is still polled and delivered if the new key's account has it, and a failure Runware reports for the task still ends it. Only a task Runware no longer knows is read by key: it ends the job only under the key that submitted it, since another (a new provider's, or even a new key of the same account) may just not know the task; under any other key the job stays open until its deadline.

### What the plugin remembers

Almost nothing. Each job it reported failed (by Runware, or at its deadline) is a file of its own in `runware-video-failed-jobs/` in the seller's data directory, named by its task UUID, so a later retrieve of it answers the same, also after a restart, and a video can't be delivered after its channel closed. Every Runware provider and seller process sharing the directory reads the same files and never overwrites another's. A record is written once and synced (with any directory created for it) before `FAILED` is reported, and read after syncing its directory, so a record counts only once it is on disk. It is kept a day past its job's deadline, so a seller clock set back after the job failed can't reopen it, and removed after that when the seller starts, or when it saves a failure (at most once an hour). A content-free seller (`ANTSEED_CONTENT_FREE_LOGS=1`) saves a fixed reason instead of Runware's, which can quote the request.

- A failure Runware reports that can't be saved is not reported: the job stays open and ends at its deadline, which needs no record (the request ID carries when the job was accepted).
- A deadline failure that can't be saved is still reported, and the running seller remembers it until it can save it with a later failure.
- A job whose record can't be read is not polled until it can be (its deadline still ends it).

In memory it also tracks the retrieves delivering a video, for the `IN_PROGRESS` rule above.

Runware bills the seller for every job it runs, so a create whose answer is lost (a timeout, a server error, or no acknowledgement) is looked up with a free `getResponse`, up to three times two seconds apart: a task Runware took is handed to the buyer like any other. A refusal (a 4xx answer other than HTTP 408) and a connection that never opened are a clear no and are not looked up; HTTP 408, which a proxy between may answer after passing the create on, is looked up like a timeout. A rate limit is passed on as `429 upstream_rate_limited` with Runware's `Retry-After`, whether Runware answers HTTP 429 or puts a rate-limit code in the answer's body; a temporary error code in the body (a timeout, Runware unavailable) is not taken as a refusal, and the task is looked up.

Images, videos and audio can be public https URLs or inline `data:` URLs. Inline media goes inside the Runware task itself: the plugin uploads nothing separately (no media storage task) and keeps nothing to clean up. How long Runware keeps a task's inputs is up to Runware's own retention policy. Any other value (plain http, a URL with credentials, a bare UUID) is refused: Runware would read a UUID as media stored in the seller's own account.

### Seedance fields

| Request field | Runware field |
| --- | --- |
| `prompt` | `positivePrompt` |
| `start_image_url`, `image_url` / `end_image_url` | first / last of `inputs.frameImages` |
| `image_urls`, `reference_image_urls` | `inputs.referenceImages` |
| `video_urls`, `reference_video_urls` | `inputs.referenceVideos`; with `task: editing` or `extension` (Seedance 2.5 only), the one source in `inputs.video` and `settings.operation` |
| `audio_urls`, `reference_audio_urls` | `inputs.referenceAudios` |
| `task` | `editing` or `extension` of one source video, on Seedance 2.5 only; `reference` and `auto` send the videos as references |
| `duration` | `duration` (`auto` for an edit, whose length follows its source; for an extension, the length added) |
| `resolution`, `aspect_ratio` | `width` and `height` from the model's size table (16:9 for `auto`), or `resolution` beside a start image or a source video |
| `generate_audio`, `audio` | `settings.audio` (Runware's default is on, like fal's) |
| `draft` | `settings.draft` (Seedance 2.5, 480p only) |
| `seed` | `seed` (Seedance 2.5, 0 to 2147483647) |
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
| `bitrate_mode: high` | `outputQuality: 99` |

Fields Runware has no equivalent for are not sent: `cfg_scale`, `enable_safety_checker`, `return_last_frame`, `end_user_id`, and `seed` on Seedance 2.0, 2.0 Fast and Kling. None of them changes the price.

### Refused before payment

A reference video, edit or extension (anything in `video_urls` or `reference_video_urls`) is answered `400 unsupported_video_input` when the service's pricing has no `reference_video: "true"` component priced above zero whose every match applies to the create, because Runware bills the input video's seconds on top of the output. The others are answered `422 invalid_video_request`, all without calling Runware:

- a create without `duration`, which the buyer pays for
- a create without `resolution` when the service is priced by resolution (billing prices the resolution a create names, so the model's default would match no price), and a resolution not spelled as the model lists it (`720p`, `4k`, never `720P`)
- a create without a concrete `aspect_ratio` (left out, or `auto` where no applicable component prices `auto` itself) where the price depends on the aspect ratio, and one without a boolean `generate_audio` or `audio` where it depends on audio: left out, the plugin or Runware would pick them (a 16:9 size, Kling's sound), and billing would price neither. An option is needed only where a component prices by it and fits the rest of the create: with ratios priced only at 4k, a 720p create may leave the ratio out
- a `task` that is not one of the listed values, or a `draft` that is not true or false (`null` included): it would fall back to the default unseen
- `video_url` and `audio_url`: a bare source would be billed on top of the output without a price; Seedance sources go in `video_urls`
- media that is neither a public https URL nor an inline `data:` URL, and a media list (`video_urls`, `image_urls`, an element's `reference_image_urls`, ...) holding anything but non-empty strings: billing counts the list as given, so an entry left out would be paid for
- a seed on Seedance 2.5 that is not a whole number from 0 to 2147483647, Runware's range
- `task: editing` with a source that is not an inline MP4 whose length in whole seconds, rounded down, is `duration`: the edit is as long as its source
- an `output_format` other than `mp4`, or `codec: H265`: only an MP4 counts as delivered, so another container would never be paid for
- an `aspect_ratio` other than `auto` beside a start image on Seedance 2.5 or Kling, or with an edit or extension: the video keeps the image's or the source's ratio, so the requested ratio, which billing prices, would not hold
- frame images together with reference images, videos or audio, and an end image without a start image
- more references than the model takes: Seedance 2.5 up to 30 images, 10 videos and 10 audio files; Seedance 2.0 and 2.0 Fast up to 9, 3 and 3

### Pricing

Seedance bills by pixels per second, so a ratio larger than 16:9 at the same resolution (4:3, 21:9) costs a little more: price each resolution at its largest size. Reference audio, Kling elements (an element's video included), multi-prompt and shot type add nothing. Reference videos, edits and extensions are billed on the input video's seconds as well as the output's, at about half Runware's video-to-video rate per second each; Runware caps the reference videos at 30 seconds in total (15.2 on Seedance 2.0), however many there are, so add a flat `video_generations` component matched on `reference_video: "true"` for that cap, on top of the per-second price.

Kling bills 1.5 times with sound. Sound is on unless the create turns it off. Billing reads the first of `generate_audio` and `audio` that is set, and a create where neither gives a boolean has no `audio` billing attribute, so price Kling at the with-sound rate (or price by `audio`, which then requires the create to say; buyers' model lists then show no per-second price for the offer unless a component without an `audio` match also prices it).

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

The flat reference-video charge covers Runware's cost at its input cap; keep it, rather than lowering it to fit a buyer's limit. With it, a 5-second 480p create with a reference video costs $2.9955 (5 × $0.1251 + $2.37), within a buyer's default limit of $5 per video. A 5-second 720p one costs $6.4785 (5 × $0.2697 + $5.13), so only buyers who raised that limit can buy the 720p tier and above: `payments.maxVideoRequestUsdc` in the buyer's config, a string in USDC base units (`"7000000"` for $7).
