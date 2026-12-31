// Command mobius runs the Mobius server.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
	"time"

	gork "github.com/gork-labs/gork/pkg/api"
	"gopkg.in/natefinch/lumberjack.v2"

	"github.com/Mobius-Toolkit/Mobius/internal/api"
	"github.com/Mobius-Toolkit/Mobius/internal/auth"
	"github.com/Mobius-Toolkit/Mobius/internal/bun"
	"github.com/Mobius-Toolkit/Mobius/internal/config"
	"github.com/Mobius-Toolkit/Mobius/internal/engine"
	"github.com/Mobius-Toolkit/Mobius/internal/github"
	"github.com/Mobius-Toolkit/Mobius/internal/runner"
	"github.com/Mobius-Toolkit/Mobius/internal/setup"
	"github.com/Mobius-Toolkit/Mobius/internal/store"
	"github.com/Mobius-Toolkit/Mobius/web"
)

const help = `Usage: mobius [COMMAND]

Commands:
  serve   Start the server (the default)
  init    Write the config file

Options:
  -h, --help  Show this help text

Environment:
  MOBIUS_CONFIG  The path of the config file (default ~/.mobius/config.toml)
  IP             The address to listen on: 127.0.0.1 (the default) or 0.0.0.0
  PORT           The port to listen on (default 6363)
`

const (
	logMaxSizeMB  = 10
	logMaxBackups = 14
	// bunReadyTimeout is the time that the Bun server program has to answer after the start of Mobius. The engine starts
	// its agent sessions in that program.
	bunReadyTimeout = time.Minute
)

func newLogFile(dataDir string) *lumberjack.Logger {
	return &lumberjack.Logger{
		Filename:   filepath.Join(dataDir, "logs", "mobius.log"),
		MaxSize:    logMaxSizeMB,
		MaxBackups: logMaxBackups,
	}
}

func main() {
	switch filepath.Base(os.Args[0]) {
	case "gh":
		os.Exit(runner.GH(os.Args[1:], os.Getenv))
	case "mobius-port":
		os.Exit(runner.Port(os.Args[1:], os.Getenv, os.Stdout, os.Stderr))
	}
	if os.Getenv("GORK_EXPORT") == "1" {
		router := api.Routes(http.NewServeMux(), nil, nil, nil, nil, "")
		spec := gork.GenerateOpenAPI(router.GetRegistry(), gork.WithTitle("Mobius"), gork.WithVersion("0.1.0"))
		if err := json.NewEncoder(os.Stdout).Encode(spec); err != nil {
			log.Fatal(err)
		}
		return
	}

	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "serve", "init":
	case "-h", "--help":
		fmt.Print(help)
		return
	default:
		fmt.Fprintf(os.Stderr, "mobius: unknown argument `%s`\n\n%s", command, help)
		os.Exit(2)
	}

	configPath := os.Getenv("MOBIUS_CONFIG")
	if configPath == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			fail(err)
		}
		configPath = filepath.Join(home, ".mobius", "config.toml")
	}
	if command == "init" {
		if err := setup.Run(context.Background(), os.Stdin, os.Stdout, configPath, os.Getenv("PATH")); err != nil {
			fail(err)
		}
		return
	}
	if err := serve(configPath); err != nil {
		fail(err)
	}
}

func serve(configPath string) error {
	cfg, err := config.Load(configPath)
	if err != nil {
		return err
	}

	path := os.Getenv("PATH")
	programs := []string{"tar"}
	for _, b := range cfg.Roles.Bindings() {
		programs = append(programs, runner.Program(b.Binding.Harness))
	}
	slices.Sort(programs)
	missing := runner.Missing(path, slices.Compact(programs)...)
	if runner.FindGH(path) == "" {
		missing = append(missing, "gh")
	}
	for _, program := range missing {
		fmt.Fprintf(os.Stderr, "mobius: `%s` is not on PATH\n", program)
	}
	if len(missing) > 0 {
		os.Exit(1)
	}

	ip := "127.0.0.1"
	switch text := os.Getenv("IP"); text {
	case "", "127.0.0.1":
	case "0.0.0.0":
		ip = "0.0.0.0"
	default:
		return fmt.Errorf("IP: must be 127.0.0.1 or 0.0.0.0, not %s", text)
	}
	port := uint64(6363)
	if text := os.Getenv("PORT"); text != "" {
		if port, err = strconv.ParseUint(text, 10, 16); err != nil {
			return fmt.Errorf("PORT: must be a port number, not %q", text)
		}
	}

	lock, err := store.Lock(cfg.DataDir)
	if err != nil {
		return err
	}
	defer func() { _ = lock.Close() }()
	log.SetOutput(io.MultiWriter(os.Stderr, newLogFile(cfg.DataDir)))

	ctx := context.Background()
	dbPath := filepath.Join(cfg.DataDir, "mobius.db")
	db, err := store.Open(ctx, dbPath)
	if err != nil {
		return fmt.Errorf("%s: %w", dbPath, err)
	}
	bunPath, err := bun.Path()
	if err != nil {
		return err
	}
	bunSocket := filepath.Join(cfg.DataDir, "bun.sock")
	githubAPI := "https://api.github.com"
	goSocket := filepath.Join(cfg.DataDir, "go.sock")
	rolesEnv, err := bun.RolesEnv(cfg.Roles)
	if err != nil {
		return err
	}
	trustedUsersEnv, err := bun.StringListEnv("MOBIUS_TRUSTED_USERS", cfg.TrustedUsers)
	if err != nil {
		return err
	}
	trustedBotsEnv, err := bun.StringListEnv("MOBIUS_TRUSTED_BOTS", cfg.TrustedBots)
	if err != nil {
		return err
	}
	bunServer, err := bun.Start(bunPath, dbPath, bunSocket, githubAPI, runner.AgentPath(cfg.DataDir, path), cfg.PollInterval, cfg.HousekeeperInterval, engine.Release,
		"MOBIUS_GO_SOCKET="+goSocket, "MOBIUS_UI_URL="+cfg.UIURL, rolesEnv, trustedUsersEnv, trustedBotsEnv)
	if err != nil {
		return err
	}
	defer bunServer.Stop()
	readyCtx, stopReady := context.WithTimeout(ctx, bunReadyTimeout)
	err = bunServer.WaitReady(readyCtx)
	stopReady()
	if err != nil {
		return err
	}
	queries := store.New(db)
	a, err := auth.Start(ctx, queries, cfg.AccessPassword)
	if err != nil {
		return err
	}

	gh, err := github.New(queries, githubAPI, "https://github.com", cfg.TrustedUsers)
	if err != nil {
		return err
	}
	if err := runner.Prepare(cfg.DataDir); err != nil {
		return err
	}
	if err := queries.DeleteDrainSessions(context.Background()); err != nil {
		return err
	}
	if err := queries.DeleteDrainUntracks(context.Background()); err != nil {
		return err
	}
	e := engine.New(db, gh, cfg, engine.Agents{
		Addr: net.JoinHostPort("127.0.0.1", strconv.FormatUint(port, 10)),
		Path: path,
	})
	e.SetBun(bunServer)
	e.SetBunSocket(bunSocket)
	stopGoSocket, err := api.ServeGoSocket(e, goSocket)
	if err != nil {
		return err
	}
	defer stopGoSocket()
	e.ReadHarnessChoices(ctx)
	if err := e.Recover(ctx); err != nil {
		return err
	}
	go e.Run(ctx)

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM)
	for _, sig := range []os.Signal{os.Interrupt, syscall.SIGHUP} {
		if !signal.Ignored(sig) {
			signal.Notify(signals, sig)
		}
	}
	go func() {
		<-signals
		bunServer.Stop()
		os.Exit(0)
	}()

	mux := http.NewServeMux()
	api.Routes(mux, queries, a, gh, e, bunSocket)
	api.AgentRoutes(mux, bunSocket, e.BunRelease)
	dist, err := fs.Sub(web.Dist, "dist")
	if err != nil {
		return err
	}
	mux.Handle("/", web.Handler(dist))

	addr := net.JoinHostPort(ip, strconv.FormatUint(port, 10))
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("listen on http://%s", addr)
	return srv.ListenAndServe()
}

func fail(err error) {
	fmt.Fprintf(os.Stderr, "mobius: %v\n", err)
	os.Exit(1)
}
