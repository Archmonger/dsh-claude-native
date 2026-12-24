/**
 * dsh-claude-native client half: the Settings -> Models card that curates
 * which Claude models the picker offers. One checkbox per model Claude
 * reports, plus Save and "Every model" to clear the allowlist.
 *
 * What it writes is `models` in the `claude-native` namespace: unset or empty
 * means every model; a non-empty list is an exact allowlist (see
 * lib/catalog.js). Discovery goes through llm.discoverModels, which reports
 * every candidate, so a disabled model stays on the list and can be enabled.
 */
window.__ModuleLoader__.load({
	id: "dsh-claude-native",
	factory: (require) => {
		var module = { exports: {} };

		const MODELS_KEY = "claude-native";

		function mountModelsCard(require, ctx) {
			const React = require("react");
			const h = React.createElement;
			const { useState, useEffect, useRef } = React;
			const useSafeLayoutEffect = typeof React.useLayoutEffect === "function" ? React.useLayoutEffect : useEffect;

			const titleStyle = { margin: 0, fontSize: 13, fontWeight: 500, color: "var(--dsw-alias-label-primary)" };
			const noteStyle = { margin: 0, fontSize: 12, lineHeight: "18px", color: "var(--dsw-alias-label-tertiary)" };
			const errorStyle = { ...noteStyle, color: "var(--dsw-alias-state-error-primary)" };
			const listStyle = { listStyle: "none", margin: "4px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 6 };
			const rowStyle = { display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--dsw-alias-label-primary)" };
			const idStyle = { fontFamily: "var(--dsh-font-mono, monospace)", fontSize: 11, color: "var(--dsw-alias-label-tertiary)" };
			const buttonStyle = {
				alignSelf: "flex-start",
				height: 30,
				padding: "0 12px",
				font: "inherit",
				fontSize: 13,
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-interactive-bg-hover)",
				border: ".5px solid var(--dsw-alias-border-l4)",
				borderRadius: "var(--dsw-radius-md)",
				cursor: "pointer",
			};

			let cached;
			const formScope = (ns) => {
				if (cached !== undefined && cached.ns === ns) return cached.scope;
				const configForms = ctx.configForms;
				if (typeof configForms?.get !== "function") return null;
				cached = { ns, scope: configForms.get(ns) };
				return cached.scope;
			};

			function useForm(scope) {
				const [snapshot, setSnapshot] = useState(() => scope?.getSnapshot());
				useEffect(() => {
					if (!scope) {
						setSnapshot(undefined);
						return undefined;
					}
					setSnapshot(scope.getSnapshot());
					return scope.subscribe(() => setSnapshot(scope.getSnapshot()));
				}, [scope]);
				return snapshot;
			}

			function useCatalog(ns, route, nonce) {
				const [state, setState] = useState({ status: "loading", models: [], error: "" });
				useEffect(() => {
					const llm = ctx.remote?.llm;
					if (typeof llm?.discoverModels !== "function") {
						setState({ status: "error", models: [], error: "this client exposes no model directory" });
						return undefined;
					}
					let alive = true;
					setState({ status: "loading", models: [], error: "" });
					llm.discoverModels(ns, { provider: route }).then(
						(response) => {
							if (!alive) return;
							if (response?.ok !== true) {
								setState({ status: "error", models: [], error: String(response?.error?.message ?? "the host refused the model list") });
								return;
							}
							setState({ status: "ready", models: Array.isArray(response.value) ? response.value : [], error: "" });
						},
						(error) => {
							if (alive) setState({ status: "error", models: [], error: String(error?.message ?? error) });
						},
					);
					return () => {
						alive = false;
					};
				}, [ns, route, nonce]);
				return state;
			}

			// The saved allowlist, or null when the list is unset/empty (every model).
			function readSaved(snapshot) {
				const value = snapshot?.value?.models;
				const ids = (Array.isArray(value) ? value : [])
					.map((entry) => (typeof entry === "string" ? entry : entry?.id))
					.filter((id) => typeof id === "string" && id.length > 0);
				return ids.length > 0 ? ids : null;
			}

			function candidateRows(models, saved) {
				const rows = models.map((model) => ({ id: model.id, name: typeof model.name === "string" && model.name ? model.name : model.id }));
				const known = new Set(rows.map((row) => row.id));
				for (const id of saved ?? []) if (!known.has(id)) rows.push({ id, name: id });
				return rows;
			}

			function sameIds(left, right) {
				const a = new Set(left);
				const b = new Set(right);
				if (a.size !== b.size) return false;
				for (const id of a) if (!b.has(id)) return false;
				return true;
			}

			function ClaudeModelsCard(props) {
				// The host renders this slot inside collapsed saved rows too, before
				// the row's Edit button is pressed. Only the open/setup/add postures
				// show the card; observe the host row class so expanding it reveals
				// the details without remounting the registration.
				const cardRef = useRef(null);
				const [revealed, setRevealed] = useState(false);
				useSafeLayoutEffect(() => {
					const node = cardRef.current;
					if (!node || typeof node.closest !== "function") {
						setRevealed(true);
						return undefined;
					}
					const row = node.closest("li");
					if (!row) {
						setRevealed(true);
						return undefined;
					}
					const update = () => {
						const classes = String(row.className || "").split(/\s+/);
						const savedRow = classes.some((name) => name.endsWith("rowCard"));
						const openRow = classes.some((name) => name.endsWith("rowCardOpen"));
						setRevealed(!savedRow || openRow);
					};
					update();
					if (typeof MutationObserver !== "function") return undefined;
					const observer = new MutationObserver(update);
					observer.observe(row, { attributes: true, attributeFilter: ["class"] });
					return () => observer.disconnect();
				}, []);

				return h(
					React.Fragment,
					null,
					h("span", { ref: cardRef, hidden: true, style: { display: "none" } }),
					revealed ? h(ClaudeModelsEditor, props) : null,
				);
			}

			function ClaudeModelsEditor(props) {
				const route = props.provider?.provider ?? "claude-native";
				const ns = props.provider?.settingsNs ?? MODELS_KEY;
				const scope = formScope(ns);
				const snapshot = useForm(scope);
				const [nonce, setNonce] = useState(0);
				const catalog = useCatalog(ns, route, nonce);
				const [draft, setDraft] = useState(null);
				const [busy, setBusy] = useState(false);
				const [message, setMessage] = useState("");
				const [failure, setFailure] = useState("");

				const saved = readSaved(snapshot);
				const rows = candidateRows(catalog.models, saved);
				const enabled = new Set(draft ?? saved ?? catalog.models.map((model) => model.id));
				const writable = snapshot?.status === "ready" && snapshot?.writable === true;
				const dirty = draft !== null && !sameIds(draft, saved ?? catalog.models.map((model) => model.id));

				const toggle = (id) => {
					setMessage("");
					setFailure("");
					setDraft(() => {
						const next = new Set(enabled);
						if (next.has(id)) next.delete(id);
						else next.add(id);
						return next;
					});
				};

				// scope.mutate() answers false when the host refused the write (conflict,
				// or the field is no longer volatile); the form has reloaded itself, so the
				// draft must not be reported as saved.
				const persist = async (ops, done) => {
					if (!scope || !writable || busy) return;
					setBusy(true);
					setFailure("");
					setMessage("");
					try {
						const written = await scope.mutate(ops, snapshot.revision);
						if (!written) {
							setFailure("The host refused the save and reloaded the form. Check the list and try again.");
							return;
						}
						setDraft(null);
						setMessage(done);
					} catch (error) {
						setFailure(String(error?.message ?? error));
					} finally {
						setBusy(false);
					}
				};

				const save = () => {
					const ordered = rows.map((row) => row.id).filter((id) => enabled.has(id));
					if (ordered.length === 0) {
						setFailure("Keep at least one model checked, or use “Every model” to drop the list.");
						return;
					}
					return persist([{ op: "set", path: ["models"], value: ordered }], "Saved. The picker offers exactly these models.");
				};

				const resetAll = () => persist([{ op: "unset", path: ["models"] }], "Every model Claude reports is offered again.");

				return h(
					"div",
					{ style: { display: "flex", flexDirection: "column", gap: 8, padding: "2px 0" } },
					h("span", { style: titleStyle }, "Claude models"),
					h(
						"p",
						{ style: noteStyle },
						"Choose the models Claude offers in the model picker. An unchecked model is hidden from the picker but still resolves for a session that already selected it, and it stays on this list so you can enable it again.",
					),
					catalog.status === "loading" ? h("p", { style: noteStyle }, "Reading the models Claude reports…") : null,
					catalog.status === "error"
						? h(
								"div",
								{ style: { display: "flex", flexDirection: "column", gap: 6 } },
								h("p", { style: errorStyle, role: "alert" }, `Could not read the model list: ${catalog.error}`),
								h("button", { type: "button", style: buttonStyle, onClick: () => setNonce((value) => value + 1) }, "Retry"),
							)
						: null,
					snapshot !== undefined && snapshot.status !== "ready" ? h("p", { style: noteStyle }, `Waiting for the claude-native settings form… (${snapshot.status})`) : null,
					snapshot === undefined ? h("p", { style: noteStyle }, "This client exposes no settings form for claude-native.") : null,
					catalog.status === "ready" && snapshot?.status === "ready"
						? h(
								"ul",
								{ style: listStyle, role: "group", "aria-label": "Claude models" },
								rows.map((row) =>
									h(
										"li",
										{ key: row.id, style: rowStyle },
										h(
											"label",
											{ style: { display: "flex", alignItems: "center", gap: 8, cursor: writable ? "pointer" : "default" } },
											h("input", { type: "checkbox", checked: enabled.has(row.id), disabled: !writable || busy, onChange: () => toggle(row.id) }),
											h("span", null, row.name),
											row.name === row.id ? null : h("span", { style: idStyle }, row.id),
										),
									),
								),
							)
						: null,
					snapshot?.status === "ready"
						? h(
								"div",
								{ style: { display: "flex", alignItems: "center", gap: 8 } },
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || !dirty, onClick: save }, busy ? "Saving…" : "Save"),
								h("button", { type: "button", style: buttonStyle, disabled: !writable || busy || saved === null, onClick: resetAll }, "Every model"),
								dirty ? h("span", { style: noteStyle }, "Unsaved changes") : null,
							)
						: null,
					failure ? h("p", { style: errorStyle, role: "alert" }, failure) : null,
					message ? h("p", { style: noteStyle, role: "status" }, message) : null,
				);
			}

			return ClaudeModelsCard;
		}

		module.exports.name = "claude-native-client";
		// Services the card reads. cordis guards dotted service ids, so `remote.llm`
		// needs its exact entry or the card throws at render time.
		module.exports.inject = ["slots", "remote", "remote.llm", "configForms"];
		module.exports.MODELS_KEY = MODELS_KEY;
		module.exports.apply = (ctx) => {
			// Settings -> Models: curate which Claude models the picker offers.
			const ClaudeModelsCard = mountModelsCard(require, ctx);
			ctx.slots.inject("settings.models.provider-card", () =>
				ctx.slots.register({ name: "settings.models.provider-card", key: MODELS_KEY }, ClaudeModelsCard),
			);
		};
		return module.exports;
	},
});
