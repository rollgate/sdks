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
	{"sdk-node sdk-go sdk-python sdk-java sdk-dotnet", "TestAttributeRules",
		regexp.MustCompile(`attribute-\w+ did not become true`),
		"only user_id reaches /sdk/flags: email and attributes never do (/sdk/identify does not exist on the API)"},
	{"sdk-go sdk-python sdk-java sdk-dotnet", "TestAttributeRulesStreaming",
		regexp.MustCompile(`attribute-\w+ did not become true`),
		"same as TestAttributeRules: streaming refetches with user_id only"},
	{"sdk-node", "TestAttributeRulesStreaming/number",
		regexp.MustCompile(`attribute-number did not become true`),
		"the local evaluator knows greater_than/less_than, the API sends gt/gte/lt/lte"},
	{"sdk-node sdk-go sdk-python sdk-java sdk-dotnet", "TestSegmentRule",
		regexp.MustCompile(`segment rule`),
		"segments match on attributes, see TestAttributeRules"},
	{"sdk-node sdk-go sdk-dotnet", "TestTypedValuesMatchTheAPI",
		regexp.MustCompile(`typed value`),
		"getString/getNumber/getJson never read the \"values\" of the answer and return the default"},
	{"sdk-python sdk-java", "TestTypedValuesMatchTheAPI",
		regexp.MustCompile(`typed value`),
		"the SDK has no typed getters: the test service answers the default, change it when they are added"},
	{"sdk-node", "TestAPIDownKeepsTheValues/truncated",
		regexp.MustCompile(`kept did not become false`),
		"the ETag is stored before the body is read: after a truncated answer every poll gets a 304"},
	{"sdk-node", "TestOutageWithoutErrorHandler",
		regexp.MustCompile(`UncaughtException`),
		"a failed poll emits \"error\": with no listener Node ends the application"},
}

func knownDefect(sdk, test string) *knownFailure {
	for i, k := range known {
		if (test == k.tests || strings.HasPrefix(test, k.tests+"/")) && strings.Contains(" "+k.sdks+" ", " "+sdk+" ") {
			return &known[i]
		}
	}
	return nil
}
