if (root) {
    const exportsObj = {
        mountSpeedTelemetry,
        formatAbortReasonForUI,
        openUsageDashboardModal,
    };
    root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, exportsObj);
    root.__antigravityTelemetry = exportsObj;
    root.__antigravityMountTelemetry = function mountTelemetryModule(payload) {
        if (payload && typeof setExpSnapshot === 'function') setExpSnapshot(payload);
        if (root.__AGY_TELEMETRY_LOADED__) return;
        root.__AGY_TELEMETRY_LOADED__ = true;
        mountSpeedTelemetry(() => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-speed-telemetry', true) : true));
    };
}
