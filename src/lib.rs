mod config;
mod control_panel_inlined;
mod host_ops;
mod http;
mod operator;
mod pilot;
mod state;

use mod_api::{
    Config, ConfigFile, ConfigKind, ConfigLoadingEvent, ConfigReloadingEvent, Hooks, HostSide,
    RegisterConfigsEvent, ServerHost, ServerStartedEvent, ServerStoppedEvent, ServerStoppingEvent,
    ServerTickEvent, ServerTickPhase,
};
use std::sync::atomic::Ordering;

#[derive(Default)]
struct Mod;

#[mod_api::horizon_mod]
impl Hooks for Mod {
    fn register_configs(&self, _host: HostSide, event: &mut RegisterConfigsEvent<'_>) {
        event.configs.push(Config::new(
            "livecam",
            ConfigKind::Server,
            config::DEFAULT_CONFIG,
        ));
    }

    fn config_loading(&self, _host: HostSide, event: &mut ConfigLoadingEvent<'_>) {
        apply_config(event.config);
    }

    fn config_reloading(&self, _host: HostSide, event: &mut ConfigReloadingEvent<'_>) {
        apply_config(event.config);
    }

    fn server_started(&self, _host: &mut dyn ServerHost, _event: &mut ServerStartedEvent) {
        state::SHARED.server_active.store(true, Ordering::SeqCst);
        state::SHARED.current_tick_rate.store(20, Ordering::SeqCst);
        *state::SHARED
            .last_pilot_tick
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = None;
        http::reconcile_listener();
    }

    fn server_stopping(&self, _host: &mut dyn ServerHost, _event: &mut ServerStoppingEvent) {
        stop_server();
    }

    fn server_stopped(&self, _host: &mut dyn ServerHost, _event: &mut ServerStoppedEvent) {
        stop_server();
    }

    fn server_tick(&self, host: &mut dyn ServerHost, event: &mut ServerTickEvent<'_>) {
        match event.phase {
            ServerTickPhase::ServerTickEnd { world_running } => {
                let tick = event.context.tick.get();
                state::SHARED.tick.store(tick, Ordering::SeqCst);
                host_ops::drain_queue(host);
                if world_running {
                    host_ops::advance_active_path(host, tick);
                }
                host_ops::refresh_snapshot(host, tick);
                // Picks up config reloads (bind/token) without doing thread
                // work in the Config phase.
                http::reconcile_listener();
            }
            ServerTickPhase::ServerTickStart { .. } => {}
            _ => {}
        }
    }
}

fn apply_config(file: &ConfigFile) {
    if file.mod_id == "livecam" {
        let mut parsed = config::parse_config(&file.text);
        let mut current = state::lock_config();
        parsed.pilot_revision = current.pilot_revision.wrapping_add(1);
        *current = parsed;
    }
}

fn stop_server() {
    state::clear_timelapse_owner();
    let was_active = state::SHARED.server_active.swap(false, Ordering::SeqCst);
    if !was_active && state::lock_listener().is_none() {
        return;
    }
    http::stop_listener();
    host_ops::fail_pending_commands("server is stopping");
    *state::lock_active_path() = None;
    state::lock_snapshot().active_path = None;
}
