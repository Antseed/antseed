# @antseed/provider-runware-image

Sells Runware image models through the OpenAI Images API. Buyers use any OpenAI images client; the seller translates each request to a Runware `imageInference` task (`POST https://api.runware.ai/v1`) and the answer back.

## Configuration

```bash
antseed config seller add-provider runware-images --plugin runware-image
export RUNWARE_IMAGE_API_KEY='replace-with-your-runware-key'
```

- `RUNWARE_IMAGE_API_KEY`: Runware API key, sent as `Authorization: Bearer <key>`
- `RUNWARE_IMAGE_BASE_URL`: optional, defaults to `https://api.runware.ai` (the plugin adds `/v1`). It must use https (plain http only for localhost), without credentials, query or fragment, since the seller key and buyer images go to it.
- `ANTSEED_ALLOWED_SERVICES`: the services to sell (64 characters at most), each a name of your own without `@` (buyers read `peer@service`), such as `qwen-image`, that `ANTSEED_SERVICE_ALIAS_MAP_JSON` maps to a Runware model ID (AIR) such as `runware:108@1`
- `ANTSEED_SERVICE_ALIAS_MAP_JSON`: service → Runware model ID (`upstreamModel` in the seller config), for every service. Buyers call the service by its own name; the seller sends it to the model.
- `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON`: `openai-images` pricing with `output_images`, optionally matched on `size`, `quality`, `resolution` or `input_images` (see [Pricing](#pricing))
- `ANTSEED_SERVICE_CAPABILITIES_JSON`: optional capabilities to advertise
- `RUNWARE_IMAGE_MIN_BALANCE_USD`: optional, default `0`. Models stop being advertised while the Runware balance is at or below it.

```json
"runware-images": {
  "plugin": "runware-image",
  "services": {
    "qwen-image": {
      "upstreamModel": "runware:108@1",
      "categories": ["image", "creative"],
      "unitBillingModels": {
        "openai-images": {
          "version": 1,
          "components": [{ "unit": "output_images", "priceUsd": 0.006 }]
        }
      }
    }
  }
}
```

Any Runware image model can be sold. At startup the seller reads each model's request schema from Runware's docs (`https://runware.ai/docs/models/index.json` and the schema it links) and announces the OpenAI fields the model takes as `supportedParameters`, and `inputs: ["text", "image"]` when it edits images. When a schema can't be read, every mapped field of a generation is sent and Runware refuses what the model does not take, and edits are refused: only the schema says whether a model takes several reference images or one seed image. Health sweeps try a missing schema again, and the service announces its fields and takes edits once it is read. A model Runware does not list publicly has no schema, so it sells generations only. Schemas already read are read again every 6 hours, keeping the last one when a read fails; capabilities set in `ANTSEED_SERVICE_CAPABILITIES_JSON` are never replaced.

Each health sweep reads the model's status from the same list, a free call: a model Runware lists as anything but `live` or `deprecated` stops being advertised, and one it does not list publicly is reported unknown. The sweep also reads the account balance with Runware's free `accountManagement` task.

## Requests

| Antseed path | Runware task |
| --- | --- |
| `POST /v1/images/generations` (JSON) | `imageInference` |
| `POST /v1/images/edits` (multipart, `image` or repeated `image[]`, optional `mask`) | `imageInference` with the images as data URLs in `inputs.referenceImages`, or in `inputs.seedImage` for image-to-image models that take one image, and the mask in `inputs.maskImage` |

OpenAI fields are mapped to Runware's:

- `prompt` → `positivePrompt`
- `n` → `numberResults` (1 to 10, or fewer when the model takes fewer)
- `size` → `width` and `height` (`WIDTHxHEIGHT` without leading zeros, as billing reads it, within the model's limits). A generation with no size, or `auto`, and no `resolution` gets OpenAI's default `1024x1024` on any model whose schema takes a width and height and allows 1024, since Runware refuses some models' generations without one even where the schema doesn't require it (Seedream 5.0 Pro). An edit with no size keeps the model's own choice (usually its reference image's size), except on a model whose schema requires a size (Qwen-Image, FLUX.2), which gets `1024x1024` too.
- `resolution` → `resolution`, one of the model's tiers (`1K`, `2K`, `4K`, …), instead of a size
- `quality` → `settings.quality`, one of the model's values (GPT Image: `low`, `medium`, `high`, …)
- `background` → `settings.background`; `moderation: "low"` → `settings.moderation` when the model takes it
- `output_format` → `outputFormat` (`png`, the default as in OpenAI's API, `jpeg` or `webp`); `output_compression` → `outputQuality`, within Runware's 20 to 99
- `response_format`: `b64_json` (default; Runware answers with the images inline) or `url` (Runware's public image URL, which it keeps for 7 days). An inline answer reaches the buyer in one frame, so it is capped at about 15.9 MiB: a larger one is answered `400`, asking for fewer or smaller images or `url`, though Runware has made (and billed the seller for) the images.

`seed` and `negative_prompt` go to Runware (as `seed` and `negativePrompt`) when the model takes them. Every other field is refused, Runware's own included, so a request can't get a larger, dearer or extra image than the one it is billed for. A priced option the model does not take (`quality` on Seedream, `resolution` on GPT Image) or a value it does not list is refused rather than ignored, and so is `size` together with `resolution`.

## Pricing

Price each service at Runware's price for its dearest output for each billed option. Runware's image prices depend on the model: by pixels for many (Seedream, FLUX), by `quality` and size for GPT Image, by `resolution` tier for Nano Banana. A request that leaves out `size` or `quality` is billed as `auto`, for generations and edits alike, so one `auto` price covers both. The plugin sends `1024x1024` for an `auto` size in two cases: a generation without `resolution` on a model whose schema it read, that takes a width and height and allows 1024; and an edit on a model whose schema requires a size. Otherwise the model chooses: an edit's output usually follows its reference images, and a model read without its schema picks its own size. An `auto` quality is never sent, so the model chooses it too. Price each `auto` component at the dearest output that can match it on either endpoint: for example, the price of the largest size an edit can make, or the model's dearest quality (`quality: "auto"` on GPT Image). After upgrading, recheck existing `auto` prices against this.

Runware bills the images an edit sends as input for some models (GPT Image among them). Price those with `input_images` components, the number of image files the edit sends, on top of the output price, as the `provider-fal-image` README describes.

Runware's refusal of a request is passed on with its reason (its own 4xx status, or `400` for a refusal in a successful answer), and a rate limit `429` with Runware's `Retry-After`; neither counts against the service's health. An exhausted Runware account reaches the buyer as `503 upstream_unavailable` (the seller's runtime replaces the plugin's `402`, so the account stays private), and a refused key or an unclear answer as `502`.

Runware makes the images while the request waits, for up to 4 minutes, which leaves the buyer (who waits 5) time for payment, an edit's upload and the answer. A generation that takes longer is answered `504` and not charged, though Runware may still bill the seller for it.
