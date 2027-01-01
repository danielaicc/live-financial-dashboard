# The tour video

A short video that shows what the app does. A script opens the live demo in a
browser, scrolls and clicks through it, and films that: no AI-made pictures, no
editing by hand and nothing to upload. Kokoro, a small free voice model, reads
the voiceover on the same computer, with no account or key. The website, the
video and the README pictures are remade each time `main` changes.

**It never holds up a feature.** It is not part of `npm test` or the pull
request checks. If a scene stops working, that part is skipped with a warning.
If the whole tour fails, the website still publishes and keeps the last one.

## When to change it

| Your change | What to do |
| --- | --- |
| A major new feature | Add a scene, or show it in the scene it belongs to |
| A screen looks different | Usually nothing: the next video shows the new look |
| A bug fix or small change | Nothing |

It can go in the same pull request or a later one.

## Adding a scene

Everything is in [tour-scenes.mjs](tour-scenes.mjs). Copy a scene and edit it:

```js
{
  id: 'calendar', view: 'calendar',              // a name, and the page (#/calendar)
  title: 'Know what is coming',                  // big caption
  text: 'Bills, subscriptions and paydays.',     // small caption
  say: 'The calendar shows the bills coming up.', // voiceover
  steps: [{ hold: 1.5 }, { click: '#cal-next' }, { hold: 3 }],
  picture: 'Upcoming bills, month by month',     // describes its still picture
},
```

| Step | What happens |
| --- | --- |
| `{ hold: 2 }` | Stay still for 2 seconds |
| `{ scrollTo: '#some-id' }` | Glide down to that part of the page |
| `{ click: '#some-id' }` | Move the pointer there and click |
| `{ type: { into: '#some-id', text: '120' } }` | Type into a box |
| `{ choose: { from: '#some-id', option: 'Travel' } }` | Pick from a drop-down list |
| `{ file: { name, content } }` | Choose a made-up file on the Import page |

A scene stays on screen until its voiceover ends. Three extras: `stillFirst: true`
takes the still picture before the steps instead of after. `stillOnly: true` keeps
the scene out of the video but still makes its picture for the website and README,
for when the video gets too long. `setup` sends one request to the demo first, for
made-up data the scene needs. A scene with `card: true` is words only.

## Keeping it good

- **One idea per scene, 4 to 8 seconds.** One short sentence of voiceover, two
  at most. Keep the whole video under about 100 seconds: when it grows past
  that, merge or drop a scene.
- **Show the feature doing its job,** not its settings.
- **Plain words.** Say what the person gets. No product or technical terms.
- **Only what is already in the app,** and only made-up data.
- **Write the voiceover for the ear.** Spell out what the voice trips over
  ("A.I.", "4 0 1 k").

## Seeing the result (optional)

```sh
npm run tour -- calendar   # one scene, a few seconds
npm run tour               # everything, about a minute
```

Then open `demo/dist/tour/tour.mp4`. This needs `ffmpeg` and Playwright
(`npm install --no-save playwright && npx playwright install chromium`).

For the good voice, run `pip install kokoro-onnx==0.7.0 soundfile==0.14.0`; the
first run downloads 115 MB. Without it you hear a plain computer voice (`say` on
a Mac, `libttspico-utils` on Linux), or nothing. To use another voice, change
`VOICE` in [tour-voice.py](tour-voice.py) to
[one of these](https://huggingface.co/hexgrad/Kokoro-82M/blob/main/VOICES.md).
