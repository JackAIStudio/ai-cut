// Internal helper. Use official CLI session credentials, never take keys as arguments.
package main

import (
	"encoding/json"
	"errors"
	"github.com/volcengine/ve-tos-golang-sdk/v2/tos"
	"github.com/volcengine/volcengine-go-sdk/volcengine/credentials/clicreds"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
)

func require(ok bool) {
	if !ok {
		os.Exit(1)
	}
}
func main() {
	in, err := os.Stdin.Stat()
	require(err == nil && in.Mode()&os.ModeCharDevice == 0)
	out, err := os.Stdout.Stat()
	require(err == nil && out.Mode()&os.ModeCharDevice == 0)
	var target struct {
		Action string
		Bucket string
		Key    string
	}
	require(json.NewDecoder(os.Stdin).Decode(&target) == nil)
	if target.Action != "session" {
		require(target.Action == "" || target.Action == "sign")
		require(regexp.MustCompile("^lite-asr-[a-f0-9]{20}$").MatchString(target.Bucket))
		require(regexp.MustCompile("^asr/[a-f0-9]{32}\\.wav$").MatchString(target.Key))
	}
	home, err := os.UserHomeDir()
	require(err == nil)
	// The SDK's shared cache coordinates refresh with ve. Never return CLI tokens.
	session, err := clicreds.RefreshCliCredentials(filepath.Join(home, ".volcengine", "config.json"), "jackaicut-lite")
	if err != nil {
		// Return only a category. OAuth errors can contain private identifiers.
		var coded interface{ Code() string }
		if errors.As(err, &coded) {
			switch coded.Code() {
			case "CliConsoleLoginRefreshTokenFailed":
				os.Exit(75)
			case "CliConfigProfileNotFound", "CliConsoleLoginRefreshTokenExpired", "CliConsoleLoginRefreshTokenMissing",
				"CliConsoleLoginClientIDMissing", "CliConsoleLoginCacheMissing", "CliConsoleLoginCacheDirMissing":
				os.Exit(77)
			}
		}
		os.Exit(1)
	}
	require(session != nil && session.PersistErr == nil)
	v := session.Value
	require(v.SessionToken != "" && v.AccessKeyID != "" && v.SecretAccessKey != "")
	if target.Action == "session" {
		require(json.NewEncoder(os.Stdout).Encode(map[string]bool{"ready": true, "renewed": session.Refreshed, "saved": session.Persisted}) == nil)
		return
	}
	c := tos.NewStaticCredentials(v.AccessKeyID, v.SecretAccessKey)
	c.WithSecurityToken(v.SessionToken)
	host := "tos-cn-beijing.volces.com"
	client, err := tos.NewClientV2("https://"+host, tos.WithCredentials(c), tos.WithRegion("cn-beijing"))
	require(err == nil)
	link, err := client.PreSignedURL(&tos.PreSignedURLInput{HTTPMethod: "GET", Bucket: target.Bucket, Key: target.Key, Expires: 600})
	require(err == nil)
	u, err := url.Parse(link.SignedUrl)
	require(err == nil && u.Scheme == "https" && u.Host == target.Bucket+"."+host && u.Path == "/"+target.Key && u.Query().Get("X-Tos-SignedHeaders") == "host")
	require(json.NewEncoder(os.Stdout).Encode(link.SignedUrl) == nil)
}
