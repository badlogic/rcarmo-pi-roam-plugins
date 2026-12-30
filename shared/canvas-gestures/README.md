# Canvas gestures

Attach navigation to an element, not the document. Mindmap and System Map own different node hit tests, editing gestures and wheel policies; their `accepts` predicate must give those handlers precedence and reject nested scrollers. The adapter never creates or commits a content edit.

```ts
import { attachGestures } from './gestures.ts';
const detach = attachGestures(stage, { camera, accepts: event => event.target === stage });
// On unmount:
detach();
```

The default is wheel zoom and background drag pan. `wheel: 'trackpad'` pans on a normal wheel and zooms on Ctrl-wheel. Ctrl-wheel is left to the browser unless the caller explicitly sets `allowCtrlWheel`. Inputs, links and editable elements are excluded. Navigation uses screen-pixel thresholds and supports two-touch pinch. A pointer cancellation, lost capture, blur, Escape or detach ends the gesture without an edit. Caller owns focus, permissions, stale revision cancellation, and domain gesture commit. No remote event should be passed as a local pointer event. Test real browser integration separately.

Adapted from Kurowire v0.16.1 commit `869974225e197ad592db5c8f6eea120a32da1650`: `grid/gestures.ts` pan and threshold, and the wheel/pointer lifecycle in `grid/stage.ts` and `grid/pointer.ts`. Scene and editing dependencies were removed. See `../kurowire-MIT.txt`.

`pointerAccepts` and `wheelAccepts` override the optional shared `accepts` predicate separately. This permits wheel zoom over node graphics while leaving node drags to the consumer. Pointer capture starts only after the screen-space threshold (or second-touch takeover), so a node click retains its target. The stage must set an appropriate `touch-action` CSS policy for two-touch navigation. The adapter listens for pointer movement and release on its owning window and removes those listeners on detach. Wheel deltas are capped at 1000 CSS pixels per event; zero and non-finite deltas do nothing.

## Grid interaction

Mindmap passes `wheel: "grid", allowCtrlWheel: true`. Ordinary deltas pan. Shift turns a vertical delta sideways. Ctrl or Cmd zooms at the pointer, with a 60-pixel cap and a 0.01 exponential step. The adapter also recognises WebKit gesture events and filters pinch momentum. `pinchOnly` retains the first contact on a draggable card for a second-finger takeover. Cancel the card drag in `onStart`. `onRelease` reports a recent one-finger velocity in pixels per millisecond. The consumer must stop motion on new input, blur and teardown and respect reduced motion. System Map keeps its original wheel policy.

The grid option follows Kurowire 0.17.0 `grid/stage.ts` and `stores/camera.ts` under the same MIT notice. Run `bun test shared/canvas-gestures/gestures.test.ts` and the Mindmap and System Map browser suites.
