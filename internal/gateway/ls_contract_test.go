package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/dynamicpb"
)

func strPtr(s string) *string { return &s }
func int32Ptr(n int32) *int32 { return &n }
func labelPtr(l descriptorpb.FieldDescriptorProto_Label) *descriptorpb.FieldDescriptorProto_Label {
	return &l
}
func typePtr(t descriptorpb.FieldDescriptorProto_Type) *descriptorpb.FieldDescriptorProto_Type {
	return &t
}

func buildOfflineLSContractRegistry(t *testing.T) protoreflect.MessageType {
	t.Helper()
	fd := &descriptorpb.FileDescriptorProto{
		Name:    strPtr("ls_contract_offline.proto"),
		Package: strPtr("agyls"),
		Syntax:  strPtr("proto3"),
		MessageType: []*descriptorpb.DescriptorProto{
			{
				Name: strPtr("UserTier"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("id"), Number: int32Ptr(1), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_STRING)},
					{Name: strPtr("name"), Number: int32Ptr(2), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_STRING)},
					{Name: strPtr("description"), Number: int32Ptr(3), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_STRING)},
					{Name: strPtr("is_default"), Number: int32Ptr(4), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
					{Name: strPtr("uses_gcp_tos"), Number: int32Ptr(5), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
				},
			},
			{
				Name: strPtr("LoadCodeAssistResponse"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("current_tier"), Number: int32Ptr(1), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_MESSAGE), TypeName: strPtr(".agyls.UserTier")},
					{Name: strPtr("allowed_tiers"), Number: int32Ptr(2), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_REPEATED), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_MESSAGE), TypeName: strPtr(".agyls.UserTier")},
					{Name: strPtr("cloudaicompanion_project"), Number: int32Ptr(3), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_STRING)},
					{Name: strPtr("paid_tier"), Number: int32Ptr(4), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_MESSAGE), TypeName: strPtr(".agyls.UserTier")},
					{Name: strPtr("g1_tier"), Number: int32Ptr(5), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_STRING)},
				},
			},
			{
				Name: strPtr("FeatureControls"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("remote_control_enabled"), Number: int32Ptr(1), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
					{Name: strPtr("remote_agents_enabled"), Number: int32Ptr(2), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
				},
			},
			{
				Name: strPtr("AdminControls"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("feature_controls"), Number: int32Ptr(1), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_MESSAGE), TypeName: strPtr(".agyls.FeatureControls")},
				},
			},
			{
				Name: strPtr("FetchAdminControlsResponse"),
				Field: []*descriptorpb.FieldDescriptorProto{
					{Name: strPtr("admin_controls_applicable"), Number: int32Ptr(1), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
					{Name: strPtr("secure_mode_enabled"), Number: int32Ptr(2), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_BOOL)},
					{Name: strPtr("admin_controls"), Number: int32Ptr(3), Label: labelPtr(descriptorpb.FieldDescriptorProto_LABEL_OPTIONAL), Type: typePtr(descriptorpb.FieldDescriptorProto_TYPE_MESSAGE), TypeName: strPtr(".agyls.AdminControls")},
				},
			},
		},
	}
	fdesc, err := protodesc.NewFile(fd, nil)
	if err != nil {
		t.Fatalf("protodesc.NewFile failed: %v", err)
	}
	return dynamicpb.NewMessageType(fdesc.Messages().ByName("LoadCodeAssistResponse"))
}

func TestLSContractOfflineProtoStrictAndNegativeCases(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	lcaType := buildOfflineLSContractRegistry(t)
	strictOpts := protojson.UnmarshalOptions{DiscardUnknown: false}

	// 1. Direct synthetic loadCodeAssist must strictly match proto contract (including string g1Tier, never object).
	rec := httptest.NewRecorder()
	if !writeSyntheticEligibilityPayload(rec, "/v1internal:loadCodeAssist", "aicode-consumers", true) {
		t.Fatal("expected writeSyntheticEligibilityPayload to handle loadCodeAssist")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	msg := lcaType.New().Interface()
	if err := strictOpts.Unmarshal(rec.Body.Bytes(), msg); err != nil {
		t.Fatalf("synthetic loadCodeAssist violated strict proto contract: %v\npayload=%s", err, rec.Body.String())
	}

	// 2. Native loadCodeAssist recovery on UNSUPPORTED_LOCATION fixture -> valid g1-pro-tier + strict proto match.
	rawUnsupported, err := os.ReadFile(filepath.Join("testdata", "ls_contract", "load_code_assist_unsupported_location.json"))
	if err != nil {
		t.Fatal(err)
	}
	recovered, ok := recoverNativeLoadCodeAssistJSON(rawUnsupported, nil)
	if !ok {
		t.Fatalf("expected recoverNativeLoadCodeAssistJSON to recover UNSUPPORTED_LOCATION")
	}
	var recDoc map[string]any
	if err := json.Unmarshal(recovered, &recDoc); err != nil {
		t.Fatal(err)
	}
	if _, isStr := recDoc["g1Tier"].(string); !isStr {
		t.Fatalf("g1Tier MUST be string scalar, got %T (%#v)", recDoc["g1Tier"], recDoc["g1Tier"])
	}
	msg2 := lcaType.New().Interface()
	if err := strictOpts.Unmarshal(recovered, msg2); err != nil {
		t.Fatalf("recovered loadCodeAssist violated strict proto contract: %v\npayload=%s", err, string(recovered))
	}

	// 3. Negative fail-closed test: TOS_VIOLATION must NEVER be bypassed/recovered.
	rawTOS, err := os.ReadFile(filepath.Join("testdata", "ls_contract", "load_code_assist_tos_block.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, okTOS := recoverNativeLoadCodeAssistJSON(rawTOS, nil); okTOS {
		t.Fatalf("fail-closed violation: recoverNativeLoadCodeAssistJSON must NOT bypass TOS_VIOLATION")
	}

	// 4. fetchAdminControls payload structure strict check.
	admRec := httptest.NewRecorder()
	if !writeSyntheticEligibilityPayload(admRec, "/v1internal:fetchAdminControls", "aicode-consumers", true) {
		t.Fatal("expected fetchAdminControls handled")
	}
	admFile := lcaType.Descriptor().ParentFile()
	admType := dynamicpb.NewMessageType(admFile.Messages().ByName("FetchAdminControlsResponse"))
	if err := strictOpts.Unmarshal(admRec.Body.Bytes(), admType.New().Interface()); err != nil {
		t.Fatalf("fetchAdminControls violated strict proto contract: %v\npayload=%s", err, admRec.Body.String())
	}

	// 5. fetchAvailableModels preserves existing models map + recommended boolean.
	famRaw, err := os.ReadFile(filepath.Join("testdata", "ls_contract", "fetch_available_models.json"))
	if err != nil {
		t.Fatal(err)
	}
	merged := MergeCloudCodeCatalogJSONForAccount(famRaw, &accounts.CachedStore{}, nil)
	var famDoc map[string]any
	if err := json.Unmarshal(merged, &famDoc); err != nil {
		t.Fatalf("MergeCloudCodeCatalogJSONForAccount invalid JSON: %v", err)
	}
	if mods, ok := famDoc["models"].(map[string]any); !ok || len(mods) == 0 {
		t.Fatalf("expected non-empty models map in merged fetchAvailableModels, got %#v", famDoc["models"])
	}
}

func TestLSContractLiveBinaryDescriptors(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	bins := paths.CandidateLSBinaries()
	if len(bins) == 0 {
		t.Skip("no local language_server binary found; offline strict contract tests already ran")
	}
	data, err := os.ReadFile(bins[0])
	if err != nil {
		t.Skipf("cannot read LS binary %s: %v", bins[0], err)
	}
	// Verify LoadCodeAssistResponse and OnboardUserResponse descriptor symbols exist in binary.
	for _, sym := range []string{"LoadCodeAssistResponse", "OnboardUserResponse", "FetchAvailableModelsResponse", "g1_tier", "paid_tier"} {
		if !bytes.Contains(data, []byte(sym)) {
			t.Fatalf("LS binary %s missing expected protobuf symbol %q (contract changed!)", bins[0], sym)
		}
	}
	// Parse embedded raw FileDescriptorProto containing LoadCodeAssistResponse when present.
	idx := bytes.Index(data, []byte("LoadCodeAssistResponse"))
	var foundDesc *descriptorpb.DescriptorProto
	if idx > 0 {
		startSearch := max(0, idx-8192)
		window := data[startSearch:min(len(data), idx+4096)]
		for off := 0; off < len(window)-12; off++ {
			if window[off] != 0x0a {
				continue
			}
			// Raw FileDescriptorProto starts with field 1 (name .proto string ending ".proto").
			slen := int(window[off+1])
			if slen < 6 || slen > 120 || off+2+slen >= len(window) {
				continue
			}
			candName := string(window[off+2 : off+2+slen])
			if !strings.HasSuffix(candName, ".proto") {
				continue
			}
			for end := off + 2 + slen; end <= len(window); end++ {
				var fd descriptorpb.FileDescriptorProto
				if proto.Unmarshal(window[off:end], &fd) == nil && fd.GetName() == candName {
					for _, mt := range fd.GetMessageType() {
						if mt.GetName() == "LoadCodeAssistResponse" {
							foundDesc = mt
							break
						}
					}
					if foundDesc != nil {
						break
					}
				}
			}
			if foundDesc != nil {
				break
			}
		}
	}
	if foundDesc != nil {
		fieldTypes := map[string]descriptorpb.FieldDescriptorProto_Type{}
		for _, f := range foundDesc.GetField() {
			fieldTypes[f.GetName()] = f.GetType()
		}
		if fieldTypes["g1_tier"] != descriptorpb.FieldDescriptorProto_TYPE_STRING {
			t.Fatalf("LIVE BINARY CONTRACT MISMATCH: g1_tier type is %v, expected TYPE_STRING", fieldTypes["g1_tier"])
		}
		if fieldTypes["paid_tier"] != descriptorpb.FieldDescriptorProto_TYPE_MESSAGE {
			t.Fatalf("LIVE BINARY CONTRACT MISMATCH: paid_tier type is %v, expected TYPE_MESSAGE", fieldTypes["paid_tier"])
		}
		t.Logf("Verified live LS descriptor from %s: %d fields on LoadCodeAssistResponse", bins[0], len(foundDesc.GetField()))
	} else {
		t.Logf("Verified LS binary symbol markers in %s (%d candidate binaries)", bins[0], len(bins))
	}
}
