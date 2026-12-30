import { Button, IconButton } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	ExpandLessIcon,
	ExpandMoreIcon,
	PickRow,
	RowList,
	RowNote,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useId, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { BROWSE_MAX_PAGE, type BrowsePage, type BrowseQuery } from "./contract.ts";
import { type TrackerClient as Client, ItemInspector } from "./item-details.tsx";
import { messages } from "./messages.ts";
import styles from "./tracker.module.css";

type Kind = BrowseQuery["kind"];
type StateFilter = BrowseQuery["state"];
type Result =
	| { kind: "idle" }
	| { kind: "loading" }
	| { kind: "failed" }
	| { kind: "ready"; query: BrowseQuery; page: BrowsePage };

const stamp = (time: number) =>
	new Date(time).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric" });
const rowStates = { open: "stateOpen", closed: "stateClosed", merged: "stateMerged", draft: "stateDraft" } as const;
const visibility = {
	public: "visibilityPublic",
	internal: "visibilityInternal",
	private: "visibilityPrivate",
} as const;

// Explicit, owner-only paging beyond the recent window. Nothing here polls:
// a page is read only when the owner chooses Browse, Previous or Next, and
// changing any picker discards the page instead of fetching a new one.
// Browsed items get no Send to Agent action; public sharing stays limited to
// the recent, anonymously rechecked rows in the dashboard above.
export function BrowseOlder({
	client,
	binding,
	origin,
	repos,
	rateLimited,
}: {
	client: Client;
	binding: string;
	origin: string;
	repos: readonly string[];
	rateLimited: boolean;
}) {
	const { t } = useMessages(messages);
	const id = useId();
	const [repo, setRepo] = useState(repos[0] ?? "");
	const [kind, setKind] = useState<Kind>("all");
	const [state, setState] = useState<StateFilter>("all");
	const [result, setResult] = useState<Result>({ kind: "idle" });
	const [detail, setDetail] = useState<string>();
	const request = useRef(0);
	const abort = useRef<AbortController>(undefined);

	// Untracking the chosen repository (or reconnecting, which remounts the
	// dashboard under a new binding) must not leave its page on screen.
	useEffect(() => {
		if (repo && !repos.includes(repo)) {
			request.current++;
			abort.current?.abort();
			setRepo(repos[0] ?? "");
			setResult({ kind: "idle" });
			setDetail(undefined);
		}
	}, [repo, repos]);
	useEffect(
		() => () => {
			request.current++;
			abort.current?.abort();
		},
		[],
	);

	const discard = () => {
		request.current++;
		abort.current?.abort();
		setResult({ kind: "idle" });
		setDetail(undefined);
	};
	const load = (page: number) => {
		if (!repo || !binding || rateLimited || result.kind === "loading") return;
		const query: BrowseQuery = { binding, repo, kind, state, page };
		const ticket = ++request.current;
		abort.current?.abort();
		const controller = new AbortController();
		abort.current = controller;
		setDetail(undefined);
		setResult({ kind: "loading" });
		void client.browse(query, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)).then(
			(pageData) => {
				if (request.current === ticket && !controller.signal.aborted)
					setResult({ kind: "ready", query, page: pageData });
			},
			() => {
				if (request.current === ticket && !controller.signal.aborted) setResult({ kind: "failed" });
			},
		);
	};

	const ready = result.kind === "ready" ? result : undefined;
	const meta = ready
		? [
				t(visibility[ready.page.repo.visibility]),
				ready.page.repo.archived && t("archived"),
				ready.page.repo.defaultBranch && t("defaultBranch", ready.page.repo.defaultBranch),
				ready.page.repo.openIssues !== undefined && t("openIssues", ready.page.repo.openIssues),
				ready.page.repo.stars !== undefined && t("starCount", ready.page.repo.stars),
			]
				.filter(Boolean)
				.join(" · ")
		: "";
	return (
		<section className={styles.group} aria-labelledby={`${id}-browse`}>
			<div className={styles.heading}>
				<h2 id={`${id}-browse`}>{t("browseOlder")}</h2>
			</div>
			<RowNote>{t("browseNote")}</RowNote>
			<RowList>
				<PickRow
					label={t("repository")}
					presentation="dropdown"
					value={repo}
					options={repos.map((name) => ({ value: name, label: name }))}
					onPick={(value) => {
						setRepo(value);
						discard();
					}}
				/>
				<PickRow
					label={t("browseKind")}
					presentation="dropdown"
					value={kind}
					options={[
						{ value: "all", label: t("browseAllKinds") },
						{ value: "issues", label: t("browseIssuesOnly") },
						{ value: "pulls", label: t("browsePullsOnly") },
					]}
					onPick={(value) => {
						setKind(value as Kind);
						discard();
					}}
				/>
				<PickRow
					label={t("browseState")}
					presentation="dropdown"
					value={state}
					options={[
						{ value: "all", label: t("browseAllStates") },
						{ value: "open", label: t("browseOpenOnly") },
						{ value: "closed", label: t("browseClosedOnly") },
					]}
					onPick={(value) => {
						setState(value as StateFilter);
						discard();
					}}
				/>
			</RowList>
			<div className={styles.actions}>
				<Button
					density="compact"
					hierarchy="secondary"
					disabled={!repo || !binding || rateLimited || result.kind === "loading"}
					onClick={() => load(1)}
				>
					{t("browseLoad")}
				</Button>
				{ready && (
					<output aria-live="polite">
						{ready.page.total === undefined
							? t("browsePage", ready.page.page)
							: t("browsePageTotal", ready.page.page, ready.page.total)}
					</output>
				)}
			</div>
			{result.kind === "loading" && <LoadingStatus label={t("browseLoading")} />}
			{result.kind === "failed" && <ErrorLine text={t("browseFailed")} />}
			{ready && (
				<>
					{meta && <small>{meta}</small>}
					{ready.page.repo.description && (
						<p className={styles.browseDescription}>{ready.page.repo.description}</p>
					)}
					{ready.page.items.length ? (
						<table className={styles.work} aria-label={t("browseList", ready.page.repo.name)}>
							{ready.page.items.map((item) => {
								const key = `${item.pr ? "pr" : "issue"}:${item.number}`;
								const open = detail === key;
								const inspector = `${id}-${key.replace(":", "-")}`;
								const itemKind = t(item.pr ? "pr" : "issue");
								const metadata = [
									item.state && t(rowStates[item.state]),
									item.comments !== undefined && t("comments", item.comments),
								]
									.filter(Boolean)
									.join(" · ");
								const url = `${origin}/${ready.page.repo.name.split("/").map(encodeURIComponent).join("/")}/${item.pr ? "pulls" : "issues"}/${item.number}`;
								return (
									<tbody key={key}>
										<tr>
											<td>
												<div className={styles.item}>
													<small className={styles.number} id={`${inspector}-number`}>
														{itemKind} #{item.number}
													</small>{" "}
													{metadata && (
														<small className={styles.meta} id={`${inspector}-meta`} title={metadata}>
															{metadata}
														</small>
													)}
													<a
														className={styles.title}
														href={url}
														aria-describedby={`${inspector}-number${metadata ? ` ${inspector}-meta` : ""}`}
														rel="noreferrer"
														target="_blank"
													>
														{item.title}
													</a>
												</div>
											</td>
											<td className={styles.slot}>
												<IconButton
													density="compact"
													hierarchy="tertiary"
													aria-label={t("detailsLabel", ready.page.repo.name, itemKind, item.number)}
													title={t(open ? "hideDetails" : "showDetails")}
													aria-expanded={open}
													aria-controls={open ? inspector : undefined}
													disabled={!open && rateLimited}
													onClick={() => setDetail(open ? undefined : key)}
												>
													{open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
												</IconButton>
											</td>
											<td className={styles.browseAge}>
												<time
													title={t("updatedAt", stamp(item.updated))}
													dateTime={new Date(item.updated).toISOString()}
												>
													{stamp(item.updated)}
												</time>
											</td>
										</tr>
										{open && (
											<tr>
												<td colSpan={3}>
													<ItemInspector
														id={inspector}
														client={client}
														binding={binding}
														repo={ready.page.repo.name}
														number={item.number}
														pr={item.pr}
													/>
												</td>
											</tr>
										)}
									</tbody>
								);
							})}
						</table>
					) : (
						<RowNote>{t("browseEmpty")}</RowNote>
					)}
					<div className={styles.actions}>
						<Button
							density="compact"
							hierarchy="tertiary"
							disabled={ready.page.page <= 1 || rateLimited}
							onClick={() => load(ready.page.page - 1)}
						>
							{t("browsePrevious")}
						</Button>
						<Button
							density="compact"
							hierarchy="tertiary"
							disabled={!ready.page.hasNext || ready.page.page >= BROWSE_MAX_PAGE || rateLimited}
							onClick={() => load(ready.page.page + 1)}
						>
							{t("browseNext")}
						</Button>
					</div>
				</>
			)}
		</section>
	);
}
