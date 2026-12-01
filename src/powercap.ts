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
import { errorMessage, sourceReading } from "./sources";
import type { SourceIssue, SourceReading } from "./sources";

const _ = cockpit.gettext;

// chip name of the RAPL zones; chipDisplayName() names it after "powercap"
export const POWERCAP_CHIP = "powercap-rapl";

export const isPowercapChip = (chipName: string): boolean => chipName === POWERCAP_CHIP;

/*
 * One line per RAPL zone: id, name (the id without one), energy counter and
 * its range, in µJ;
 * "<id>\t\tunreadable" for a zone whose counter cannot be read, and "none"
 * without any RAPL zone (e.g. in most virtual machines). energy_uj is only
 * readable by root since Linux 5.10 (CVE-2020-8694, the PLATYPUS attack),
 * hence superuser. The MMIO zones (intel-rapl-mmio:*) repeat the package zone
 * of the MSR interface on recent Intel CPUs, so they are left out. Only shell
 * builtins run in the loop, so that reading the power every second starts a
 * single process. SYSFS is only set by the tests.
 */
export const POWERCAP_SCRIPT = String.raw`
sys=/sys
[ -z "$SYSFS" ] || sys=$SYSFS
found=
cd "$sys/class/powercap" 2>/dev/null || { echo none; exit 0; }
for id in intel-rapl:* amd-rapl:*; do
    [ -e "$id" ] || continue
    found=1
    zone=$id
    energy=
    [ -r "$zone/energy_uj" ] && read -r energy < "$zone/energy_uj"
    if [ -z "$energy" ]; then
        printf '%s\t\tunreadable\n' "$id"
        continue
    fi
    name=
    [ -r "$zone/name" ] && read -r name < "$zone/name"
    # a zone without a name keeps its id as label rather than disappearing
    [ -n "$name" ] || name=$id
    range=
    [ -r "$zone/max_energy_range_uj" ] && read -r range < "$zone/max_energy_range_uj"
    printf '%s\t%s\t%s\t%s\n' "$id" "$name" "$energy" "$range"
done
[ -n "$found" ] || echo none
exit 0
`;

export type RaplZone = { id: string; name: string; energy: number; range?: number | undefined };
export type RaplSample = { energy: number; time: number };

// the readable zones in the output of POWERCAP_SCRIPT
export const parsePowercap = (output: string): RaplZone[] =>
    output.split("\n").flatMap(line => {
        const [id, name, energy, range] = line.split("\t");
        const value = Number(energy);
        if (!id || !name || energy === undefined || energy.trim() === "" || !Number.isFinite(value))
            return [];
        const max = Number(range);
        return [{ id, name, energy: value, range: range?.trim() && Number.isFinite(max) && max > 0 ? max : undefined }];
    });

// the ids of the zones whose counter could not be read, in the output of POWERCAP_SCRIPT
export const unreadableZones = (output: string): string[] =>
    output.split("\n").flatMap(line => {
        const [id, name, marker] = line.split("\t");
        return id && name === "" && marker === "unreadable" ? [id] : [];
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
 * The power of the CPUs from the rows of the RAPL chip: the sum of the
 * package zones ("package-0", "package-1"), as the zones nest (a package
 * contains its core and uncore zones, psys contains the packages) and the
 * sum of all rows would count the same energy several times; undefined
 * without package zone.
 */
export const raplPackagesPower = (rows: { label: string; reading: number }[]): number | undefined => {
    const packages = rows.filter(row => /^package-\d+$/.test(row.label));
    return packages.length > 0 ? packages.reduce((sum, row) => sum + row.reading, 0) : undefined;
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

const source = (): string => _("CPU power (RAPL)");

// the reasons why some or all of the zones in the output of POWERCAP_SCRIPT give no power
export const powercapIssues = (output: string): SourceIssue[] => {
    if (output.trim() === "none")
        return [{ source: source(), reason: _("The kernel exports no RAPL energy counter (usual in a virtual machine).") }];
    const unreadable = unreadableZones(output);
    if (unreadable.length === 0)
        return [];
    return [{
        source: source(),
        reason: cockpit.format(_("Administrative access is needed: the RAPL energy counters ($0) are only readable by root since Linux 5.10."),
                               unreadable.join(", ")),
    }];
};

// the previous reading of each zone, to compute the power from
const lastSamples = new Map<string, RaplSample>();
// the reason why this machine has no RAPL zone, once known; stop asking then
let unavailable: SourceIssue[] | null = null;

/*
 * Read the CPU power; gives no chip on the first reading, which only starts
 * the counters, and the reasons for the zones that could not be read.
 */
export const readPowercap = async (): Promise<SourceReading> => {
    if (unavailable)
        return sourceReading({}, unavailable);
    try {
        const output = await cockpit.spawn(["sh", "-c", POWERCAP_SCRIPT], { err: "message", superuser: "try" });
        const time = Date.now();
        const issues = powercapIssues(output);
        // no RAPL zone at all (as opposed to zones we may not read without administrative access)
        if (output.trim() === "none") {
            unavailable = issues;
            return sourceReading({}, issues);
        }
        const zones = parsePowercap(output);
        const data = powercapChip(zones, time, lastSamples);
        lastSamples.clear();
        for (const zone of zones)
            lastSamples.set(zone.id, { energy: zone.energy, time });
        return sourceReading(data, issues);
    } catch (err) {
        return sourceReading({}, [{ source: source(), reason: errorMessage(err) }]);
    }
};
