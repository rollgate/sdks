//go:build live

package live

import (
	"regexp"
	"strings"
)

type knownFailure struct {
	sdks  string
	tests string // a test, or a parent of subtests
	fails *regexp.Regexp
	why   string
}

// known lists what the SDKs get wrong today against the real API. The tests
// still run and must fail in the declared way: any other failure is a new
// defect, and once one passes, check asks to remove its entry.
var known = []knownFailure{
	{"sdk-go sdk-dotnet", "TestTypedValuesMatchTheAPI",
		regexp.MustCompile(`typed value`),
		"getString/getNumber/getJson never read the \"values\" of the answer and return the default"},
	{"sdk-python sdk-java", "TestTypedValuesMatchTheAPI",
		regexp.MustCompile(`typed value`),
		"the SDK has no typed getters: the test service answers the default, change it when they are added"},
}

func knownDefect(sdk, test string) *knownFailure {
	for i, k := range known {
		if (test == k.tests || strings.HasPrefix(test, k.tests+"/")) && strings.Contains(" "+k.sdks+" ", " "+sdk+" ") {
			return &known[i]
		}
	}
	return nil
}
