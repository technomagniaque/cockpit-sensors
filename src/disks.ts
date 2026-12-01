/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Temperatures of the drives that lm-sensors does not see, read with
 * smartctl (smartmontools): SATA and SAS drives without the drivetemp
 * module, drives behind RAID controllers (e.g. megaraid), and NVMe drives
 * whose kernel exports no hwmon sensor. Drives that already have a hwmon
 * sensor (nvme, drivetemp) are skipped, as lm-sensors shows them.
 *
 * SMART data changes slowly and reading it can wake a controller, so the
 * drives are read at most every DISK_INTERVAL, in the background, and
 * sleeping drives are not woken up (-n standby).
 *
 * Ported from the nvme and smartctl providers of bryamzxz/cockpit-sensors;
 * smartctl reads NVMe drives too, so nvme-cli is not needed.
 */

import cockpit from "cockpit";

import type { SensorChipGroup, SensorData } from "./sensors";
import { errorMessage, sourceReading } from "./sources";
import type { SourceIssue, SourceReading } from "./sources";

const _ = cockpit.gettext;

export const DISK_INTERVAL = 60 * 1000;

// chip names of these drives start with this, e.g. "smart-sda"
export const SMART_CHIP_PREFIX = "smart-";

export const isSmartChip = (chipName: string): boolean => chipName.startsWith(SMART_CHIP_PREFIX);

// starts each record of the output of DISKS_SCRIPT
const RECORD = "\x1e";

/*
 * One record per line RECORD<kind>, then its fields after tabs:
 *  - "drive\t<device>\t<type>" for each drive that smartctl finds and that
 *    has no hwmon sensor, followed by smartctl's JSON for it; smartctl's exit
 *    status is a bit mask that is not 0 for many harmless conditions (a drive
 *    in standby, an old error in its log), so it is ignored here and the
 *    reasons are read from its JSON instead
 *  - "nosmartctl\t<device>" for each SATA/SAS drive and NVMe controller
 *    without hwmon sensor when smartctl is not installed (removable and QEMU
 *    drives aside, which have none)
 *  - "scanfailed", followed by the output of `smartctl --scan`
 *
 * `smartctl --scan` names every /dev/sd* drive "scsi", before it tells SATA
 * drives apart; "-d scsi" would read SATA drives with SCSI commands, without
 * their ATA attributes and without the standby check of -n. "-d auto" tells
 * them apart with an INQUIRY, which does not spin a drive up, before
 * smartctl checks the power mode. SYSFS is only set by the tests.
 */
// the shell's "${<variable>##*/}" (a basename without a process), which a template literal cannot spell
const basename = (variable: string): string => "${" + variable + "##*/}";

export const DISKS_SCRIPT = String.raw`
sys=/sys
[ -z "$SYSFS" ] || sys=$SYSFS
covered() {
    for hwmon in "$@"; do
        [ -e "$hwmon" ] && return 0
    done
    return 1
}
if ! command -v smartctl >/dev/null 2>&1; then
    for block in "$sys"/block/sd*; do
        [ -e "$block" ] || continue
        covered "$block"/device/hwmon/hwmon* && continue
        removable=0
        [ -r "$block/removable" ] && read -r removable < "$block/removable"
        vendor=
        [ -r "$block/device/vendor" ] && read -r vendor < "$block/device/vendor"
        [ "$removable" = 1 ] || [ "$vendor" = QEMU ] && continue
        printf '\036nosmartctl\t/dev/%s\n' "${basename("block")}"
    done
    # the NVMe controllers, whose hwmon sensor is not under their namespaces
    # (nvme0n1) when the kernel's native NVMe multipath is on
    for ctrl in "$sys"/class/nvme/nvme*; do
        [ -e "$ctrl" ] || continue
        covered "$ctrl"/hwmon* "$ctrl"/device/hwmon/hwmon* && continue
        model=
        [ -r "$ctrl/model" ] && read -r model < "$ctrl/model"
        case $model in QEMU*) continue ;; esac
        printf '\036nosmartctl\t/dev/%s\n' "${basename("ctrl")}"
    done
    exit 0
fi
if ! scan=$(smartctl --scan 2>&1); then
    printf '\036scanfailed\n%s\n' "$scan"
    exit 0
fi
printf '%s\n' "$scan" | while read -r dev opt type rest; do
    case $dev in /dev/*) ;; *) continue ;; esac
    [ "$opt" = "-d" ] || type=auto
    [ "$type" = scsi ] && type=auto
    name=${basename("dev")}
    covered "$sys/class/block/$name"/device/hwmon/hwmon* "$sys/class/nvme/$name"/hwmon* \
        "$sys/class/nvme/$name"/device/hwmon/hwmon* && continue
    printf '\036drive\t%s\t%s\n' "$dev" "$type"
    smartctl -n standby -i -A -j -d "$type" "$dev" 2>&1 < /dev/null
done
exit 0
`;

type SmartAttribute = { id?: number; raw?: { value?: number } };
type SmartMessage = { string?: string; severity?: string };
type SmartReport = {
    model_name?: string;
    serial_number?: string;
    temperature?: { current?: number };
    ata_smart_attributes?: { table?: SmartAttribute[] };
    nvme_smart_health_information_log?: { temperature?: number };
    smartctl?: { messages?: SmartMessage[] };
};

/*
 * The temperature of a drive in °C: smartctl's own reading, else the raw
 * value of ATA attribute 194 (Temperature_Celsius) or 190
 * (Airflow_Temperature_Cel), whose low byte is the temperature.
 */
export const smartTemperature = (report: SmartReport): number | undefined => {
    const current = report.temperature?.current ?? report.nvme_smart_health_information_log?.temperature;
    if (typeof current === "number" && Number.isFinite(current))
        return current;
    const table = report.ata_smart_attributes?.table ?? [];
    for (const id of [194, 190]) {
        const raw = table.find(attr => attr.id === id)?.raw?.value;
        if (typeof raw === "number" && Number.isFinite(raw))
            return raw & 0xff;
    }
    return undefined;
};

// "/dev/sda" -> "smart-sda", "/dev/bus/0" with "megaraid,3" -> "smart-bus0-megaraid3"
export const smartChipName = (device: string, type: string): string => {
    const clean = (s: string) => s.replace(/^\/dev\//, "").replace(/[^A-Za-z0-9]/g, "");
    return SMART_CHIP_PREFIX + clean(device) + (/^(auto|sat|scsi|ata|nvme)$/.test(type) ? "" : `-${clean(type)}`);
};

const disksSource = (): string => _("Disks");

/*
 * Why smartctl gave no temperature for a drive: asleep (smartctl -n standby
 * stopped before reading it), smartctl's errors, or no temperature at all
 * (e.g. a virtual or RAID volume).
 */
export const smartIssue = (report: SmartReport): string => {
    const messages = (report.smartctl?.messages ?? []).map(m => m.string?.trim() ?? "").filter(Boolean);
    const mode = messages.map(m => /^Device is in (.+?) mode/.exec(m)?.[1]).find(Boolean);
    if (mode)
        return cockpit.format(_("Asleep ($0): not read, so as not to wake it up."), mode);
    const errors = (report.smartctl?.messages ?? []).filter(m => m.severity === "error" && m.string?.trim());
    if (errors.length > 0)
        return errors.map(m => m.string?.trim()).join(" ");
    return _("smartctl reports no temperature for this drive.");
};

// parse the output of DISKS_SCRIPT into one chip per drive whose temperature is known, and why the others have none
export const parseDisks = (output: string): SourceReading => {
    const data: SensorData = Object.create(null);
    const issues: SourceIssue[] = [];
    const noSmartctl: string[] = [];

    for (const record of output.split(RECORD).slice(1)) {
        const newline = record.indexOf("\n");
        const [kind, device, type = "auto"] = record.slice(0, newline === -1 ? undefined : newline).split("\t");
        const body = newline === -1 ? "" : record.slice(newline + 1).trim();

        if (kind === "nosmartctl") {
            if (device)
                noSmartctl.push(device);
            continue;
        }
        if (kind === "scanfailed") {
            issues.push({ source: disksSource(), reason: cockpit.format(_("smartctl --scan failed: $0"), body) });
            continue;
        }
        if (kind !== "drive" || !device)
            continue;

        const source = cockpit.format(_("Disk $0"), device);
        let report: SmartReport;
        try {
            report = JSON.parse(body);
        } catch {
            const firstLine = body.split("\n")[0].trim();
            issues.push({
                source,
                reason: firstLine
                    ? cockpit.format(_("smartctl gave no JSON output (smartmontools 7.0 or later is needed): $0"), firstLine)
                    : _("smartctl gave no output."),
            });
            continue;
        }
        const temperature = smartTemperature(report);
        if (temperature === undefined) {
            issues.push({ source, reason: smartIssue(report) });
            continue;
        }

        const chip: SensorChipGroup = Object.create(null);
        const model = report.model_name?.trim();
        const serial = report.serial_number?.trim();
        chip.Adapter = serial ? `${device} (${serial})` : device;
        chip[model || device] = { temp1_input: temperature };
        data[smartChipName(device, type)] = chip;
    }

    if (noSmartctl.length > 0) {
        issues.push({
            source: disksSource(),
            reason: cockpit.format(_("smartctl (smartmontools) is not installed, and these drives have no hwmon sensor (drivetemp): $0"),
                                   noSmartctl.join(", ")),
        });
    }

    return sourceReading(data, issues);
};

// the drives as last read, the time of that reading, and whether a reading is running
let cache: SourceReading = sourceReading();
let lastRead = 0;
let reading = false;

// start reading the drives in the background when the last reading is old
const refreshDisks = (): void => {
    if (reading || Date.now() - lastRead < DISK_INTERVAL)
        return;
    reading = true;
    cockpit.spawn(["sh", "-c", DISKS_SCRIPT], { err: "message", superuser: "try" })
            .then((output: string) => { cache = parseDisks(output) })
            .catch((err: unknown) => { cache = sourceReading({}, [{ source: disksSource(), reason: errorMessage(err) }]) })
            .finally(() => {
                lastRead = Date.now();
                reading = false;
            });
};

// the drives as last read; starts a new reading when that one is old
export const readDisks = (): SourceReading => {
    refreshDisks();
    return cache;
};
