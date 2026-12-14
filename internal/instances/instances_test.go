package instances

import "testing"

func TestValidateID(t *testing.T) {
	valid := []string{"work", "app-2", "ide_team01", "A1_b-2"}
	for _, id := range valid {
		if err := ValidateID(id); err != nil {
			t.Fatalf("expected %q valid, got %v", id, err)
		}
	}
	invalid := []string{
		"",
		"1",
		"primary",
		"default",
		"../etc",
		"foo/bar",
		`foo\bar`,
		"bad space",
		"bad;rm",
		"bad$(id)",
		"this-identifier-is-way-longer-than-32-chars",
	}
	for _, id := range invalid {
		if err := ValidateID(id); err == nil {
			t.Fatalf("expected %q rejected", id)
		}
	}
}
