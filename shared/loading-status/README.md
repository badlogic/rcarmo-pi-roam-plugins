# Loading status

Use `LoadingStatus` when a pane or a meaningful part of it is waiting for data. The spinner is decorative; the text tells people what is loading. With reduced motion, the ring stays still.

```tsx
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";

<LoadingStatus label={pending ? t("loadingReport") : undefined} />
<section aria-busy={pending}>{report}</section>
```

Keep the status outside the busy content so assistive technology can announce its text during the wait. Leave the last successful result on screen if it is still useful. Clear the label on success, failure and cancellation. The component does not start, retry or monitor requests. Use Elanor's `Button` with `pending` for progress on an action button instead.

The [Usage page tests](../../plugins/usage/test/usage-view.test.tsx) cover first load, refresh with cached charts, failure and stale responses. The [Draw.io page tests](../../plugins/drawio/test/) cover loading a file independently.
