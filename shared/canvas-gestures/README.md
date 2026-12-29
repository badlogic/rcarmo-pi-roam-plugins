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
