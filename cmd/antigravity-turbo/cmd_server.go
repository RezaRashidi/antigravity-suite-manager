package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gatewayadmin"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/serverctl"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/spf13/cobra"
)

func newServerCmd(appDirOv *string) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "server",
		Short: "Configure, run, and manage headless Server Mode and its always-on system service",
	}
	cmd.AddCommand(
		newServerSetupCmd(),
		newServerToggleCmd(true),
		newServerToggleCmd(false),
		newServerStatusCmd(),
		newServerRevokeCmd(),
		newServerNginxCmd(),
		newServerRunCmd(appDirOv),
		newServerServiceCmd(appDirOv),
	)
	return cmd
}

func newServerSetupCmd() *cobra.Command {
	var user, pass, domain, bindIP string
	var port, ttl, routerPort int
	var passStdin, trustProxy, strictDomain, lockDevice, enable, outJSON bool

	cmd := &cobra.Command{
		Use:     "setup",
		Aliases: []string{"config"},
		Short:   "Configure Server Mode credentials, Nginx domain, binding, and security options via CLI",
		RunE: func(cmd *cobra.Command, _ []string) error {
			in := sharegw.ServerUpdateInput{}
			if cmd.Flags().Changed("enable") {
				in.Enabled = &enable
			} else {
				t := true
				in.Enabled = &t
			}
			if cmd.Flags().Changed("username") {
				in.Username = &user
			}
			if passStdin {
				raw, err := io.ReadAll(io.LimitReader(os.Stdin, 512))
				if err != nil {
					return err
				}
				p := strings.TrimRight(string(raw), "\r\n")
				in.Password = &p
			} else if cmd.Flags().Changed("password") {
				in.Password = &pass
			}
			if cmd.Flags().Changed("domain") {
				in.Domain = &domain
			}
			if cmd.Flags().Changed("bind-ip") {
				in.BindIP = &bindIP
			}
			if cmd.Flags().Changed("port") {
				in.Port = &port
			}
			if cmd.Flags().Changed("ttl") {
				in.TTLMinutes = &ttl
			}
			if cmd.Flags().Changed("trust-proxy") {
				in.TrustProxy = &trustProxy
			}
			if cmd.Flags().Changed("strict-domain") {
				in.StrictDomainOnly = &strictDomain
			}
			if cmd.Flags().Changed("lock-device") {
				in.LockFirstDevice = &lockDevice
			}
			view, ports, synced, err := serverctl.ApplyServerConfig(in, routerPort)
			if err != nil {
				return err
			}
			if outJSON {
				printJSON(map[string]any{"ok": true, "server": view, "ports": ports, "daemonSynced": synced})
				return nil
			}
			fmt.Printf("[OK] Server Mode configured (enabled=%v bind=%s:%d domain=%q trustProxy=%v strictDomain=%v lockDevice=%v syncedDaemon=%v)\n",
				view.Enabled, view.BindIP, view.Port, view.Domain, view.TrustProxy, view.StrictDomainOnly, view.LockFirstDevice, synced)
			return nil
		},
	}
	cmd.Flags().StringVar(&user, "username", "admin", "Server login username")
	cmd.Flags().StringVar(&pass, "password", "", "Server login password (min 10 chars; prefer --password-stdin)")
	cmd.Flags().BoolVar(&passStdin, "password-stdin", false, "Read server login password from stdin")
	cmd.Flags().StringVar(&domain, "domain", "", "Public Nginx domain (e.g. portal.example.com)")
	cmd.Flags().StringVar(&bindIP, "bind-ip", "127.0.0.1", "Bind IP address (use 127.0.0.1 behind Nginx)")
	cmd.Flags().IntVar(&port, "port", sharegw.DefaultServerPort, "Server Mode listener TCP port")
	cmd.Flags().IntVar(&ttl, "ttl", 720, "Session lifetime in minutes (15..43200)")
	cmd.Flags().BoolVar(&trustProxy, "trust-proxy", true, "Trust loopback X-Forwarded-* headers from Nginx")
	cmd.Flags().BoolVar(&strictDomain, "strict-domain", false, "Reject requests with Host not matching --domain")
	cmd.Flags().BoolVar(&lockDevice, "lock-device", false, "Lock access to a single active device IP + User-Agent")
	cmd.Flags().BoolVar(&enable, "enable", true, "Enable Server Mode immediately")
	cmd.Flags().IntVar(&routerPort, "router-port", 41999, "Local daemon control port")
	cmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	return cmd
}

func newServerToggleCmd(enable bool) *cobra.Command {
	name, verb := "enable", "Enable"
	if !enable {
		name, verb = "disable", "Disable"
	}
	var routerPort int
	var outJSON bool
	cmd := &cobra.Command{
		Use:   name,
		Short: verb + " Server Mode",
		RunE: func(_ *cobra.Command, _ []string) error {
			v := enable
			view, ports, synced, err := serverctl.ApplyServerConfig(sharegw.ServerUpdateInput{Enabled: &v}, routerPort)
			if err != nil {
				return err
			}
			if outJSON {
				printJSON(map[string]any{"ok": true, "server": view, "ports": ports, "daemonSynced": synced})
				return nil
			}
			fmt.Printf("[OK] Server Mode enabled=%v (bind=%s:%d syncedDaemon=%v)\n", view.Enabled, view.BindIP, view.Port, synced)
			return nil
		},
	}
	cmd.Flags().IntVar(&routerPort, "router-port", 41999, "Local daemon control port")
	cmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	return cmd
}

func newServerStatusCmd() *cobra.Command {
	var routerPort int
	var outJSON bool
	cmd := &cobra.Command{
		Use:   "status",
		Short: "Show Server Mode, daemon, Language Server, and systemd service status",
		RunE: func(_ *cobra.Command, _ []string) error {
			st, err := serverctl.LoadStatus(routerPort)
			if err != nil {
				return err
			}
			if outJSON {
				printJSON(st)
				return nil
			}
			srv, _ := st["server"].(sharegw.ServerConfigView)
			svc, _ := st["service"].(serverctl.ServiceStatus)
			fmt.Printf("Server Mode: enabled=%v running=%v bind=%s:%d domain=%q trustProxy=%v strictDomain=%v lockDevice=%v sessions=%d\n",
				srv.Enabled, srv.Running, srv.BindIP, srv.Port, srv.Domain, srv.TrustProxy, srv.StrictDomainOnly, srv.LockFirstDevice, srv.ActiveSessions)
			fmt.Printf("Daemon:      online=%v port=%v | LanguageServer: connected=%v port=%v\n",
				st["daemonOnline"], st["daemonPort"], st["lsConnected"], st["lsPort"])
			fmt.Printf("Service:     supported=%v installed=%v enabled=%v active=%v state=%q linger=%q\n",
				svc.Supported, svc.Installed, svc.Enabled, svc.Active, svc.State, svc.Linger)
			return nil
		},
	}
	cmd.Flags().IntVar(&routerPort, "router-port", 41999, "Local daemon control port")
	cmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	return cmd
}

func newServerRevokeCmd() *cobra.Command {
	var routerPort int
	var all, outJSON bool
	cmd := &cobra.Command{
		Use:   "revoke [sessionKey]",
		Short: "Revoke one or all active Server Mode login sessions",
		RunE: func(_ *cobra.Command, args []string) error {
			sk := ""
			if len(args) > 0 && !all {
				sk = args[0]
			}
			n, view, synced, err := serverctl.RevokeSessions(sk, routerPort)
			if err != nil {
				return err
			}
			if outJSON {
				printJSON(map[string]any{"ok": true, "revoked": n, "server": view, "daemonSynced": synced})
				return nil
			}
			fmt.Printf("[OK] Revoked %d Server Mode session(s) (syncedDaemon=%v)\n", n, synced)
			return nil
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "Revoke all active sessions")
	cmd.Flags().IntVar(&routerPort, "router-port", 41999, "Local daemon control port")
	cmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	return cmd
}

func newServerNginxCmd() *cobra.Command {
	var domain, bindIP string
	var port int
	cmd := &cobra.Command{
		Use:   "nginx-config",
		Short: "Print hardened Nginx HTTPS reverse-proxy configuration for Server Mode",
		RunE: func(_ *cobra.Command, _ []string) error {
			if domain == "" || !cmdOrEnvPort(port) {
				if st, err := serverctl.LoadStatus(41999); err == nil {
					if srv, ok := st["server"].(sharegw.ServerConfigView); ok {
						if domain == "" && srv.Domain != "" {
							domain = srv.Domain
						}
						if port <= 0 && srv.Port >= 1024 {
							port = srv.Port
						}
						if bindIP == "" && srv.BindIP != "" {
							bindIP = srv.BindIP
						}
					}
				}
			}
			fmt.Print(serverctl.RenderNginxConfig(domain, port, bindIP))
			return nil
		},
	}
	cmd.Flags().StringVar(&domain, "domain", "", "Server domain name (defaults to configured domain)")
	cmd.Flags().IntVar(&port, "port", 0, "Backend Server Mode port (defaults to configured port)")
	cmd.Flags().StringVar(&bindIP, "bind-ip", "", "Backend upstream IP (defaults to 127.0.0.1)")
	return cmd
}

func cmdOrEnvPort(p int) bool { return p >= 1024 && p <= 65535 }

func newServerRunCmd(appDirOv *string) *cobra.Command {
	var port int
	var token string
	var withApp bool
	cmd := &cobra.Command{
		Use:   "run",
		Short: "Run always-on Server Mode daemon (and optional headless Antigravity App supervisor) in foreground",
		RunE: func(_ *cobra.Command, _ []string) error {
			applyDaemonRuntimeTuning()
			ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer cancel()

			if withApp {
				go serverctl.SuperviseHeadlessApp(ctx, *appDirOv)
			}

			if os.Getenv("ANTIGRAVITY_INPROCESS_DAEMON") != "1" {
				if daemonExe := paths.ResolveDaemonExecutablePath(); daemonExe != "" {
					args := []string{
						fmt.Sprintf("--port=%d", port),
						"--auto-exit=false",
					}
					if strings.TrimSpace(token) != "" {
						args = append(args, "--session-token="+strings.TrimSpace(token))
					}
					child := exec.CommandContext(ctx, daemonExe, args...)
					child.Stdout = os.Stdout
					child.Stderr = os.Stderr
					child.Stdin = os.Stdin
					env := append([]string(nil), os.Environ()...)
					if selfExe := paths.ResolveTurboExecutablePath(); selfExe != "" {
						env = append(env, "ANTIGRAVITY_TURBO_BIN="+selfExe)
					}
					child.Env = env
					err := child.Run()
					if ctx.Err() != nil {
						return nil
					}
					return err
				}
			}

			tok := strings.TrimSpace(token)
			if tok == "" {
				tok = strings.TrimSpace(os.Getenv("AGY_SESSION_TOKEN"))
			}
			srv := sharegw.NewServer(sharegw.DefaultConfig())
			if err := srv.LoadFromDisk(); err != nil {
				fmt.Fprintf(os.Stderr, "warning: share state load failed: %v\n", err)
			}
			defer srv.ShutdownListeners()
			d := gateway.NewDaemonServer(gateway.DaemonOptions{
				Port:         port,
				SessionToken: tok,
				ShareServer:  srv,
				ShareHandler: srv,
				AutoExit:     false,
				IdleGrace:    15 * time.Second,
				ShutdownFn:   cancel,
				AdminOps:     gatewayadmin.New(),
			})
			addr, err := d.Start(ctx)
			if err != nil {
				return err
			}
			fmt.Printf("Antigravity always-on server running on %s (withApp=%v)\n", addr, withApp)
			<-ctx.Done()
			return nil
		},
	}
	cmd.Flags().IntVar(&port, "port", 41999, "Loopback router daemon port")
	cmd.Flags().StringVar(&token, "session-token", "", "Optional 256-bit capability token")
	cmd.Flags().BoolVar(&withApp, "with-app", true, "Keep Antigravity App + Language Server running in background")
	return cmd
}

func newServerServiceCmd(appDirOv *string) *cobra.Command {
	var port int
	var withApp, systemWide, outJSON bool
	cmd := &cobra.Command{
		Use:   "service [install|uninstall|start|stop|restart|status|logs|print]",
		Short: "Install and manage always-on systemd service (antigravity-server.service)",
		RunE: func(_ *cobra.Command, args []string) error {
			sub := "status"
			if len(args) > 0 {
				sub = strings.ToLower(strings.TrimSpace(args[0]))
			}
			turboExe := paths.ResolveTurboExecutablePath()
			if turboExe == "" {
				if self, err := os.Executable(); err == nil {
					turboExe = self
				}
			}
			switch sub {
			case "print":
				fmt.Print(serverctl.BuildSystemdUnit(turboExe, port, withApp, *appDirOv, systemWide))
				return nil
			case "install":
				st, msg, err := serverctl.InstallUserService(turboExe, port, withApp, *appDirOv)
				if err != nil {
					return err
				}
				if outJSON {
					printJSON(map[string]any{"ok": true, "service": st, "message": msg})
					return nil
				}
				fmt.Println(msg)
				return nil
			case "uninstall":
				msg, err := serverctl.UninstallUserService()
				if err != nil {
					return err
				}
				if outJSON {
					printJSON(map[string]any{"ok": true, "message": msg})
					return nil
				}
				fmt.Println("[OK]", msg)
				return nil
			case "status":
				if outJSON {
					printJSON(serverctl.QueryServiceStatus())
					return nil
				}
				out, err := serverctl.ControlUserService("status")
				if out != "" {
					fmt.Println(out)
				}
				return err
			case "start", "stop", "restart", "logs":
				out, err := serverctl.ControlUserService(sub)
				if out != "" {
					fmt.Println(out)
				}
				return err
			default:
				return fmt.Errorf("unknown service action %q (use install|uninstall|start|stop|restart|status|logs|print)", sub)
			}
		},
	}
	cmd.Flags().IntVar(&port, "port", 41999, "Loopback router daemon port")
	cmd.Flags().BoolVar(&withApp, "with-app", true, "Keep Antigravity App + Language Server supervised")
	cmd.Flags().BoolVar(&systemWide, "system", false, "With 'print', render multi-user system unit instead of user unit")
	cmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	return cmd
}
