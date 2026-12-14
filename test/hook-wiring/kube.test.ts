import { expect, it, vi } from "vitest";
import { ALL_AGENTS, evaluateShellCommand } from "../../src/hook/index.ts";
import { worktreePolicy } from "../../src/hook/runtime/repository.ts";
import { Fixture } from "./cross-agent-harness.ts";

const allowed = ["qa", "cloud:region:cluster/team-test"];
function decide(command: string, contexts: readonly string[] = allowed) {
  return evaluateShellCommand(command, {
    agent: "cc",
    cwd: "/repo",
    repoRoot: "/repo",
    config: { kubeWriteContexts: contexts },
  }).verdict.decision;
}
it.each([
  "apply",
  "create",
  "delete",
  "patch",
  "replace",
  "edit",
  "scale",
  "rollout restart",
  "rollout undo",
  "set image",
  "label",
  "annotate",
  "cordon",
  "drain",
  "taint",
  "auth reconcile",
  "custom-plugin",
])("requires an exact context for kubectl %s", (verb) => {
  for (const flag of ["", "--context=prod", "--context QA", "--context q"])
    expect(decide("kubectl " + verb + " " + flag)).toBe("deny");
  expect(decide("kubectl -n api --context qa " + verb)).toBe("allow");
  expect(decide("kubectl " + verb + " --context=qa", [])).toBe("deny");
});
it.each(["install", "upgrade", "rollback", "uninstall", "un", "del", "delete", "test", "external"])(
  "requires an exact context for helm %s",
  (verb) => {
    expect(decide("helm " + verb + " --kube-context qa")).toBe("allow");
    expect(decide("helm --kube-context=qa " + verb, [])).toBe("deny");
    expect(decide("helm " + verb + " --context qa")).toBe("deny");
  },
);
it.each([
  "kubectl get pods -A --context prod",
  "kubectl get pods --all-namespaces --context prod -o json",
  "kubectl --context prod -A get pods",
  'kubectl --context="$CTX" get pods -o wide',
  "kubectl --kubeconfig other describe pods",
  "kubectl logs $pod",
  "kubectl top pods -A",
  "kubectl explain pod",
  "kubectl api-resources",
  "kubectl config current-context",
  "kubectl config get-contexts",
  "kubectl rollout status deploy/app --watch --context prod",
  "kubectl auth can-i get pods",
  "helm template app ./chart",
  "kubectl kustomize ./app",
  "kubectl version -o yaml",
  "KUBECONFIG=other helm list -A --kube-context prod",
  "helm get values app --all",
  "helm status app",
  "echo 'kubectl apply'",
])("allows read %s", (command) => expect(decide(command, [])).toBe("allow"));
it.each([
  "kubectl apply -f - --context qa",
  "kubectl delete pod app --force --context qa",
  "helm upgrade --atomic --kube-context qa app chart",
  "kubectl --context qa apply -ojson",
  "kubectl --context qa -nstaging apply",
  "kubectl --context qa apply -fmanifests/app.yaml",
  "kubectl --context qa delete pod -lapp=service",
  "kubectl --context='cloud:region:cluster/team-test' apply -f file.yaml",
  "helm upgrade -i --kube-context qa app ./chart",
  "env NORMAL=yes helm upgrade app chart --kube-context=qa",
  "bash -c 'kubectl --context qa delete pod app'",
  "eval 'helm --kube-context qa upgrade app chart'",
])("allows literal write %s", (command) => expect(decide(command)).toBe("allow"));
it.each([
  'kubectl "-v$?" run get --image=test --context prod',
  'NS=prod kubectl "-n$NS" delete events --all --context prod',
  'NS=prod helm "-n$NS" upgrade list ./chart',
  'kubectl "--context$X" exec get -- sh',
  'kubectl config "-v$?" use-context view',
  "helm template app chart --post-renderer kubectl",
  "helm --kube-context qa upgrade app chart --post-renderer-args=apply",
  "helm template chart $OPTIONS",
  "KUBECTL_EXTERNAL_DIFF=custom kubectl diff -f app",
  "KUBE_EDITOR=custom kubectl --context qa edit cm app",
  "kubectl kustomize --enable-alpha-plugins --enable-exec ./dir",
  "kubectl --context qa run tmp --image=test --attach",
  "kubectl delete pod app",
  "helm upgrade app chart",
  "kubectl apply --context qa --context qa",
  "helm upgrade --kube-context=qa --kube-context=qa",
  "kubectl apply --context qa --kubeconfig other",
  "KUBECONFIG=other bash -c 'kubectl --context qa apply'",
  "export KUBECONFIG=other; kubectl --context qa apply",
  "HELM_KUBEAPISERVER=https://example.invalid helm --kube-context qa upgrade app",
  "kubectl apply --context qa --server=https://example.invalid",
  "kubectl --context qa apply -Rs https://example.invalid",
  "kubectl --context qa exec -its https://example.invalid pod -- sh",
  "kubectl --context qa run -it app",
  "kubectl --context qa proxy",
  "kubectl --context qa port-forward svc/x 8000",
  "kubectl --context qa exec pod",
  "kubectl --context qa attach pod",
  "kubectl --context qa config set-cluster qa",
  "kubectl --context qa rollout -f status restart",
  "kubectl --context prod rollout $SUB status",
  "kubectl --context qa -- delete pods",
  "kubectl --context qa --unknown value get",
  "kubectl set env deploy/app --prefix --context FOO=bar",
  "helm test --filter --kube-context qa",
  "kubectl --context $(echo qa) apply",
  "kubectl --context q* delete",
  "kubectl --context $CTX delete",
  'C=qa; kubectl --context "$C" delete',
  'C=qa; eval "kubectl --context $C delete"',
  "E='' bash -c 'kubectl -n $E get delete pod app --context prod'",
  "E='*'; kubectl -n $E get delete pod app --context prod",
  "unset KUBECONFIG -f; kubectl --context qa apply",
  "V='x KUBECONFIG'; unset $V; kubectl --context qa delete",
  "kubectl --context qa delete -n app-$NS",
  "(kubectl delete --context prod)",
  "sh <<'END'\nkubectl --context prod create\nEND",
])("rejects %s", (command) => expect(decide(command)).toBe("deny"));
it("requires agreement across linked worktrees", () => {
  expect(
    worktreePolicy({ kubeWriteContexts: allowed }, { kubeWriteContexts: ["qa", "prod"] })
      .kubeWriteContexts,
  ).toEqual(["qa"]);
  expect(worktreePolicy({}, { kubeWriteContexts: ["qa"] }).kubeWriteContexts).toEqual([]);
});
it.each(ALL_AGENTS)("loads the list in the %s launcher", async (agent) => {
  const f = new Fixture();
  try {
    for (const key of [
      "KUBECONFIG",
      "KUBERC",
      "HELM_KUBEAPISERVER",
      "HELM_KUBECONTEXT",
      "KUBE_EDITOR",
      "EDITOR",
      "VISUAL",
    ])
      vi.stubEnv(key, undefined);
    for (const [id, command, expected] of [
      ["default", "kubectl --context qa delete pod app", "deny"],
      ["configured", "kubectl --context qa delete pod app", "allow"],
      ["helm", "helm --kube-context=qa install app ./chart", "allow"],
      ["override", "env KUBECONFIG=other kubectl --context qa apply -f app", "deny"],
      ["read", "kubectl get pods -A --context prod", "allow"],
      ["editor", "kubectl --context qa edit cm app", "deny"],
      ["inherited", "kubectl --context qa apply -f app", "deny"],
      ["nested", "bash -c 'helm upgrade app ./chart'", "deny"],
    ] as const) {
      if (id === "configured")
        f.write(".harness/config.json", JSON.stringify({ hooks: { kubeWriteContexts: allowed } }));
      if (id === "editor") vi.stubEnv("EDITOR", "custom");
      if (id === "inherited") vi.stubEnv("KUBECONFIG", "alternate");
      const result = await f.observe(agent, {
        id,
        command,
        rule: "kube-write",
        expect: { cc: expected, agy: expected, codex: expected },
      });
      expect(result.decision, id).toBe(expected);
      if (expected === "deny") expect(result.audit["ruleId"]).toBe("kube-write");
    }
  } finally {
    vi.unstubAllEnvs();
    f.dispose();
  }
});
