/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * CPU power from the kernel's powercap framework (Intel RAPL, which AMD Zen
 * CPUs implement too): lm-sensors does not see it. The kernel only exports
 * an energy counter for each zone (package, core, uncore, dram, psys), so
 * the power is the change of that counter between two readings.
 *
 * Ported from the powercap provider of bryamzxz/cockpit-sensors.
 */

import cockpit from "cockpit";

import type { SensorChipGroup, SensorData } from "./sensors";

// chip name of the RAPL zones; chipDisplayName() names it after "powercap"
export const POWERCAP_CHIP = "powercap-rapl";

export const isPowercapChip = (chipName: string): boolean => chipName === POWERCAP_CHIP;

/*
 * One line per RAPL zone: id, name, energy counter and its range, in µJ.
 * energy_uj is only readable by root since Linux 5.10, hence superuser.
 * The MMIO zones (intel-rapl-mmio:*) repeat the package zone of the MSR
 * interface on recent Intel CPUs, so they are left out.
 */
export const POWERCAP_SCRIPT = String.raw`
found=
for zone in /sys/class/powercap/intel-rapl:* /sys/class/powercap/amd-rapl:*; do
    [ -e "$zone" ] || continue
    found=1
    [ -r "$zone/energy_uj" ] || continue
    printf '%s\t%s\t%s\t%s\n' "$(basename "$zone")" "$(cat "$zone/name")" "$(cat "$zone/energy_uj")" \
        "$(cat "$zone/max_energy_range_uj" 2>/dev/null)"
done
[ -n "$found" ] || echo none
exit 0
`;

export type RaplZone = { id: string; name: string; energy: number; range?: number | undefined };
export type RaplSample = { energy: number; time: number };

export const parsePowercap = (output: string): RaplZone[] =>
    output.split("\n").flatMap(line => {
        const [id, name, energy, range] = line.split("\t");
        const value = Number(energy);
        if (!id || !name || energy === undefined || energy.trim() === "" || !Number.isFinite(value))
            return [];
        const max = Number(range);
        return [{ id, name, energy: value, range: range?.trim() && Number.isFinite(max) && max > 0 ? max : undefined }];
    });

// watts between two readings of a zone's counter, which wraps around at its range
export const raplWatts = (previous: RaplSample, current: RaplSample, range?: number | undefined): number | undefined => {
    const seconds = (current.time - previous.time) / 1000;
    if (seconds <= 0)
        return undefined;
    let delta = current.energy - previous.energy;
    if (delta < 0 && range !== undefined)
        delta += range;
    if (delta < 0)
        return undefined;
    return delta / 1e6 / seconds;
};

/*
 * Label of a zone: its name, after the name of its package for subzones
 * ("intel-rapl:0:1" is "package-0 uncore"), so that the labels of several
 * CPU packages stay apart.
 */
const zoneLabel = (zone: RaplZone, zones: RaplZone[]): string => {
    // "intel-rapl:0:1" -> "intel-rapl:0"
    const parentId = /^[^:]+:[^:]+/.exec(zone.id)?.[0] ?? zone.id;
    if (parentId === zone.id)
        return zone.name;
    const parent = zones.find(z => z.id === parentId);
    return parent ? `${parent.name} ${zone.name}` : zone.name;
};

/*
 * The chip of the RAPL zones, from two successive readings, with each zone's
 * average power since the previous reading as "power1_average" (like the
 * power meters of lm-sensors).
 */
export const powercapChip = (zones: RaplZone[], time: number, previous: Map<string, RaplSample>): SensorData => {
    const chip: SensorChipGroup = Object.create(null);
    chip.Adapter = "RAPL";
    let any = false;

    for (const zone of zones) {
        const before = previous.get(zone.id);
        const watts = before ? raplWatts(before, { energy: zone.energy, time }, zone.range) : undefined;
        if (watts !== undefined) {
            chip[zoneLabel(zone, zones)] = { power1_average: Math.round(watts * 100) / 100 };
            any = true;
        }
    }

    const data: SensorData = Object.create(null);
    if (any)
        data[POWERCAP_CHIP] = chip;
    return data;
};

// the previous reading of each zone, to compute the power from
const lastSamples = new Map<string, RaplSample>();
// whether this machine has RAPL zones; stop asking once it is known to have none
let available = true;

/*
 * Read the CPU power; resolves to {} on the first reading, which only
 * starts the counters, and on machines without RAPL.
 */
export const readPowercap = async (): Promise<SensorData> => {
    if (!available)
        return {};
    try {
        const output = await cockpit.spawn(["sh", "-c", POWERCAP_SCRIPT], { err: "ignore", superuser: "try" });
        const time = Date.now();
        // no RAPL zone at all (as opposed to zones we may not read without administrative access)
        if (output.trim() === "none") {
            available = false;
            return {};
        }
        const zones = parsePowercap(output);
        const data = powercapChip(zones, time, lastSamples);
        lastSamples.clear();
        for (const zone of zones)
            lastSamples.set(zone.id, { energy: zone.energy, time });
        return data;
    } catch {
        return {};
    }
};
