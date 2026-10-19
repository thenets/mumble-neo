// Wave 1 (agent 3: transport/ certs/ web/ cmd/) owns this file.

package main

import (
	"flag"
	"fmt"
	"os"
	"sort"
	"strings"
)

// envPrefix namespaces the environment variables that mirror the flags.
const envPrefix = "MUMBLE_NEO_"

// envExempt lists flags that are actions rather than configuration, so an
// environment variable must never trigger them: a stray MUMBLE_NEO_HEALTHCHECK
// would turn the server into a probe that exits immediately.
var envExempt = map[string]bool{
	"healthcheck": true,
	"version":     true,
}

// envName maps a flag name to its environment variable:
// -allow-any-origin becomes MUMBLE_NEO_ALLOW_ANY_ORIGIN.
func envName(flagName string) string {
	return envPrefix + strings.ToUpper(strings.NewReplacer("-", "_", ".", "_").Replace(flagName))
}

// parseFlags parses args into fs and then fills every flag that was not given
// on the command line from its MUMBLE_NEO_* environment variable, if one is set
// and non-empty. The command line always wins, so a container's environment
// can be overridden per run without editing it.
//
// It works off whatever flags fs holds when it is called, so a flag added to
// run() later gets an environment variable without touching this file.
//
// It returns the names of MUMBLE_NEO_* variables that match no flag, so a typo
// is reported instead of being silently ignored.
func parseFlags(fs *flag.FlagSet, args []string, lookup func(string) (string, bool), environ []string) (unknown []string, err error) {
	addEnvUsage(fs)
	if err := fs.Parse(args); err != nil {
		return nil, err
	}

	explicit := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { explicit[f.Name] = true })

	known := map[string]bool{}
	fs.VisitAll(func(f *flag.Flag) {
		if envExempt[f.Name] {
			return
		}
		name := envName(f.Name)
		known[name] = true
		if err != nil || explicit[f.Name] {
			return
		}
		v, ok := lookup(name)
		if !ok || v == "" {
			return
		}
		if setErr := fs.Set(f.Name, v); setErr != nil {
			err = fmt.Errorf("invalid value %q for %s (flag -%s): %v", v, name, f.Name, setErr)
		}
	})
	if err != nil {
		return nil, err
	}

	for _, kv := range environ {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, envPrefix) && !known[name] {
			unknown = append(unknown, name)
		}
	}
	sort.Strings(unknown)
	return unknown, nil
}

// addEnvUsage appends a note about the environment variables to -h output.
func addEnvUsage(fs *flag.FlagSet) {
	usage := fs.Usage
	fs.Usage = func() {
		if usage != nil {
			usage()
		} else {
			fs.PrintDefaults()
		}
		fmt.Fprintf(fs.Output(), "\nEvery flag can also be set from the environment as %s<NAME>, upper case\n"+
			"with dashes as underscores (-allow-any-origin is %s). A flag given on\n"+
			"the command line takes precedence over the environment.\n",
			envPrefix, envName("allow-any-origin"))
	}
}

// parseCommandLine is parseFlags for the process itself.
func parseCommandLine() error {
	unknown, err := parseFlags(flag.CommandLine, os.Args[1:], os.LookupEnv, os.Environ())
	if err != nil {
		return err
	}
	for _, name := range unknown {
		fmt.Fprintf(os.Stderr, "mumble-neo: warning: %s matches no flag and is ignored\n", name)
	}
	return nil
}
