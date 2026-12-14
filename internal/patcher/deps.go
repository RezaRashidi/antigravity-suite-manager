package patcher

import (
	"fmt"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

var canonicalPatchOrder = []string{
	"selector",
	"models",
	"codex",
	"gemini_key",
	"rtl",
	"experiments",
	"telemetry",
	"response_export",
	"stall_guard",
	"chat_tools",
	"fork",
	"open_ide",
	"context_cost",
	"share",
	"window_bounds",
	"auto_updater",
}

func patchAppliesToTargetAndOS(id string, meta version.PatchMeta, targetKind string) (appliesTarget bool, supportedOS bool) {
	for _, t := range meta.Targets {
		if t == targetKind {
			appliesTarget = true
			break
		}
	}
	plats := meta.Platforms
	if len(plats) == 0 {
		plats = []string{"linux", "windows"}
	}
	for _, pl := range plats {
		if strings.EqualFold(pl, runtime.GOOS) {
			supportedOS = true
			break
		}
	}
	return appliesTarget, supportedOS
}

// ResolveApplyPlan expands prerequisites topologically so base patches (e.g. selector)
// always apply before dependent add-ons (models, codex, gemini_key).
func ResolveApplyPlan(reg map[string]version.PatchMeta, targetKind string, installed, requested []string) (ordered, autoAdded []string, err error) {
	installedSet := map[string]bool{}
	for _, id := range installed {
		if s := strings.TrimSpace(id); s != "" {
			installedSet[s] = true
		}
	}

	reqSet := map[string]bool{}
	var explicit []string
	if len(requested) == 0 {
		for _, id := range canonicalPatchOrder {
			meta, ok := reg[id]
			if !ok {
				continue
			}
			appTgt, supOS := patchAppliesToTargetAndOS(id, meta, targetKind)
			if appTgt && supOS {
				reqSet[id] = true
				explicit = append(explicit, id)
			}
		}
	} else {
		for _, raw := range requested {
			id := strings.TrimSpace(raw)
			if id == "" || reqSet[id] {
				continue
			}
			meta, ok := reg[id]
			if !ok {
				return nil, nil, fmt.Errorf("unknown patch id: %s", id)
			}
			appTgt, supOS := patchAppliesToTargetAndOS(id, meta, targetKind)
			if !appTgt {
				return nil, nil, fmt.Errorf("%s patch does not target %s", id, strings.ToUpper(targetKind))
			}
			if !supOS {
				return nil, nil, fmt.Errorf("%s patch is unsupported on %s", id, runtime.GOOS)
			}
			reqSet[id] = true
			explicit = append(explicit, id)
		}
	}

	visiting := map[string]bool{}
	visited := map[string]bool{}
	var visit func(id string, isPrereq bool) error
	visit = func(id string, isPrereq bool) error {
		if visited[id] {
			return nil
		}
		if visiting[id] {
			return fmt.Errorf("cyclic patch dependency at %s", id)
		}
		meta, ok := reg[id]
		if !ok {
			return fmt.Errorf("missing prerequisite patch metadata: %s", id)
		}
		appTgt, supOS := patchAppliesToTargetAndOS(id, meta, targetKind)
		if !appTgt || !supOS {
			return fmt.Errorf("prerequisite patch %s is unsupported on %s/%s", id, targetKind, runtime.GOOS)
		}
		visiting[id] = true
		for _, dep := range meta.Requires {
			dep = strings.TrimSpace(dep)
			if dep == "" {
				continue
			}
			if err := visit(dep, !reqSet[dep]); err != nil {
				return err
			}
		}
		visiting[id] = false
		visited[id] = true
		ordered = append(ordered, id)
		if isPrereq && !reqSet[id] && !installedSet[id] {
			autoAdded = append(autoAdded, id)
		}
		return nil
	}

	for _, id := range explicit {
		if err := visit(id, false); err != nil {
			return nil, nil, err
		}
	}
	return ordered, autoAdded, nil
}

// ResolveUnpatchPlan computes cascade removal so unpatching a base prerequisite (e.g. selector)
// cleanly removes any installed dependent add-ons before removing the base itself.
func ResolveUnpatchPlan(reg map[string]version.PatchMeta, installed, requested []string) (ordered, cascadeAdded []string) {
	if len(requested) == 0 {
		return nil, nil
	}
	installedSet := map[string]bool{}
	for _, id := range installed {
		if s := strings.TrimSpace(id); s != "" {
			installedSet[s] = true
		}
	}
	reqSet := map[string]bool{}
	var explicit []string
	for _, raw := range requested {
		id := strings.TrimSpace(raw)
		if id != "" && !reqSet[id] {
			reqSet[id] = true
			explicit = append(explicit, id)
		}
	}

	// Build reverse dependency map (base -> dependents)
	rev := map[string][]string{}
	for _, id := range canonicalPatchOrder {
		meta, ok := reg[id]
		if !ok {
			continue
		}
		for _, dep := range meta.Requires {
			rev[dep] = append(rev[dep], id)
		}
	}

	visited := map[string]bool{}
	var visit func(id string, isCascade bool)
	visit = func(id string, isCascade bool) {
		if visited[id] {
			return
		}
		visited[id] = true
		for _, child := range rev[id] {
			if installedSet[child] || reqSet[child] {
				visit(child, !reqSet[child])
			}
		}
		ordered = append(ordered, id)
		if isCascade && !reqSet[id] && installedSet[id] {
			cascadeAdded = append(cascadeAdded, id)
		}
	}

	for _, id := range explicit {
		visit(id, false)
	}
	return ordered, cascadeAdded
}

// EnrichStatusDependencies populates Requires, RequiredBy, MissingPrereqs, and ActiveDependents.
func EnrichStatusDependencies(reg map[string]version.PatchMeta, statuses []TargetPatchStatus) {
	installedMap := map[string]bool{}
	statusIdx := map[string]int{}
	for i, st := range statuses {
		statusIdx[st.ID] = i
		if st.Installed {
			installedMap[st.ID] = true
		}
	}
	requiredByMap := map[string][]string{}
	for _, st := range statuses {
		meta := reg[st.ID]
		for _, reqID := range meta.Requires {
			if _, ok := statusIdx[reqID]; ok {
				requiredByMap[reqID] = append(requiredByMap[reqID], st.ID)
			}
		}
	}
	for i := range statuses {
		id := statuses[i].ID
		meta := reg[id]
		statuses[i].Role = meta.Role
		if len(meta.Requires) > 0 {
			statuses[i].Requires = append([]string(nil), meta.Requires...)
			for _, reqID := range meta.Requires {
				if !installedMap[reqID] {
					statuses[i].MissingPrereqs = append(statuses[i].MissingPrereqs, reqID)
				}
			}
		}
		if children := requiredByMap[id]; len(children) > 0 {
			statuses[i].RequiredBy = append([]string(nil), children...)
			for _, childID := range children {
				if installedMap[childID] {
					statuses[i].ActiveDependents = append(statuses[i].ActiveDependents, childID)
				}
			}
		}
	}
}
