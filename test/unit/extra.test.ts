// Unit tests for the chips that lm-sensors does not see; run with `npm run test:unit`

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CPUFREQ_SCRIPT, parseCpufreq } from "../../src/cpufreq";
import { DISKS_SCRIPT, parseDisks, smartChipName, smartIssue, smartTemperature } from "../../src/disks";
import { historyMetric } from "../../src/history";
import { POWERCAP_SCRIPT, parsePowercap, powercapChip, powercapIssues, raplPackagesPower, raplWatts, unreadableZones } from "../../src/powercap";
import type { RaplSample } from "../../src/powercap";
import { chipDisplayName, extractSensorGroup, formatSensorValue, getReading } from "../../src/sensors";
import { errorMessage } from "../../src/sources";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const QUnit: any;

// a fake sysfs tree with the given files (path -> contents) and directories (path ending with "/")
const fakeTree = (files: Record<string, string>): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sensors-sysfs-"));
    for (const [file, contents] of Object.entries(files)) {
        const full = path.join(root, file);
        if (file.endsWith("/")) {
            fs.mkdirSync(full, { recursive: true });
        } else {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, contents);
        }
    }
    return root;
};

// run one of the scripts with POSIX sh (dash on Debian) and with bash, which must agree
const runScript = (script: string, env: Record<string, string>): string => {
    const outputs = ["sh", "bash"].map(shell => execFileSync(shell, ["-c", script], { env: { ...process.env, ...env }, encoding: "utf8" }));
    if (outputs[0] !== outputs[1])
        throw new Error(`sh and bash disagree:\n${outputs[0]}\n---\n${outputs[1]}`);
    return outputs[0];
};

QUnit.module("powercap", () => {
    const output = [
        "intel-rapl:0\tpackage-0\t1000000\t262143328850",
        "intel-rapl:0:0\tcore\t400000\t262143328850",
        "intel-rapl:1\tpackage-1\t5000000\t",
        "intel-rapl:1:0\tdram\tgarbage\t1",
        "intel-rapl:1:1\t\tunreadable",
        "",
    ].join("\n");

    QUnit.test("parsePowercap", assert => {
        const zones = parsePowercap(output);
        assert.deepEqual(zones.map(z => z.id), ["intel-rapl:0", "intel-rapl:0:0", "intel-rapl:1"], "unreadable counters are skipped");
        assert.equal(zones[0].range, 262143328850);
        assert.equal(zones[2].range, undefined, "a missing range is undefined");
        assert.deepEqual(unreadableZones(output), ["intel-rapl:1:1"]);
    });

    QUnit.test("powercapIssues", assert => {
        assert.deepEqual(powercapIssues("intel-rapl:0\tpackage-0\t1\t2\n"), [], "all zones readable");
        const [issue] = powercapIssues("intel-rapl:0\t\tunreadable\nintel-rapl:0:0\t\tunreadable\n");
        assert.equal(issue.source, "CPU power (RAPL)");
        assert.ok(issue.reason.includes("intel-rapl:0, intel-rapl:0:0") && issue.reason.includes("root"), "unreadable counters are explained");
        assert.ok(powercapIssues("none\n")[0].reason.includes("no RAPL"), "no RAPL at all is explained");
    });

    QUnit.test("raplWatts", assert => {
        assert.equal(raplWatts({ energy: 0, time: 0 }, { energy: 10e6, time: 2000 }), 5, "10 J in 2 s are 5 W");
        assert.equal(raplWatts({ energy: 90e6, time: 0 }, { energy: 10e6, time: 1000 }, 100e6), 20, "the counter wraps around at its range");
        assert.equal(raplWatts({ energy: 90e6, time: 0 }, { energy: 10e6, time: 1000 }), undefined, "no wrap without a range");
        assert.equal(raplWatts({ energy: 0, time: 1000 }, { energy: 1, time: 1000 }), undefined, "no time elapsed");
    });

    QUnit.test("powercapChip", assert => {
        const zones = parsePowercap(output);
        assert.deepEqual(powercapChip(zones, 1000, new Map()), {}, "the first reading only starts the counters");

        const previous = new Map<string, RaplSample>([
            ["intel-rapl:0", { energy: 0, time: 0 }],
            ["intel-rapl:0:0", { energy: 0, time: 0 }],
            ["intel-rapl:1", { energy: 1000000, time: 0 }],
        ]);
        const data = powercapChip(zones, 2000, previous);
        const chip = data["powercap-rapl"];
        assert.deepEqual(Object.keys(chip), ["Adapter", "package-0", "package-0 core", "package-1"], "subzones are named after their package");
        assert.equal(getReading(chip["package-0"] as Record<string, number>), 0.5);
        assert.equal(getReading(chip["package-1"] as Record<string, number>), 2);
        assert.deepEqual(Object.keys(extractSensorGroup(chip, "power")), ["package-0", "package-0 core", "package-1"]);
        assert.equal(chipDisplayName("powercap-rapl"), "CPU power (RAPL)");
        assert.equal(historyMetric("powercap-rapl", chip, "package-0", "power"), null, "no history");
    });

    QUnit.test("raplPackagesPower", assert => {
        const rows = [
            { label: "package-0", reading: 30 },
            { label: "package-0 core", reading: 20 },
            { label: "package-0 uncore", reading: 2 },
            { label: "package-1", reading: 25 },
            { label: "psys", reading: 70 },
        ];
        assert.equal(raplPackagesPower(rows), 55, "nested zones are not counted twice");
        assert.equal(raplPackagesPower([{ label: "psys", reading: 70 }]), undefined, "no package zone");
    });

    QUnit.test("POWERCAP_SCRIPT", assert => {
        const root = fakeTree({
            "class/powercap/intel-rapl/enabled": "1\n", // the control type, not a zone
            "class/powercap/intel-rapl:0/name": "package-0\n",
            "class/powercap/intel-rapl:0/energy_uj": "123456\n",
            "class/powercap/intel-rapl:0/max_energy_range_uj": "262143328850\n",
            "class/powercap/intel-rapl:0:0/name": "core\n",
            "class/powercap/intel-rapl:0:0/energy_uj": "", // as if unreadable
            "class/powercap/intel-rapl:1/energy_uj": "5\n", // no name: labelled by its id
            "class/powercap/intel-rapl-mmio:0/name": "package-0\n",
        });
        try {
            assert.equal(runScript(POWERCAP_SCRIPT, { SYSFS: root }),
                         "intel-rapl:0\tpackage-0\t123456\t262143328850\nintel-rapl:0:0\t\tunreadable\nintel-rapl:1\tintel-rapl:1\t5\t\n");
            assert.equal(runScript(POWERCAP_SCRIPT, { SYSFS: path.join(root, "missing") }), "none\n", "no powercap at all");
            fs.mkdirSync(path.join(root, "empty/class/powercap"), { recursive: true });
            assert.equal(runScript(POWERCAP_SCRIPT, { SYSFS: path.join(root, "empty") }), "none\n", "no RAPL zone");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

QUnit.module("cpufreq", () => {
    QUnit.test("parseCpufreq", assert => {
        const { data, issues } = parseCpufreq([
            "/sys/devices/system/cpu/cpu10/cpufreq/scaling_cur_freq:800000",
            "/sys/devices/system/cpu/cpu2/cpufreq/scaling_cur_freq:3400123",
            "/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq:4600000",
            "/sys/devices/system/cpu/cpu3/cpufreq/scaling_cur_freq:",
            "",
        ].join("\n"));
        const chip = data["cpufreq-virtual-0"];
        assert.deepEqual(Object.keys(chip), ["Adapter", "CPU 0", "CPU 2", "CPU 10"], "sorted by CPU number");
        assert.deepEqual(chip["CPU 2"], { freq1_input: 3400 }, "kHz to MHz");
        assert.deepEqual(Object.keys(extractSensorGroup(chip, "freq")), ["CPU 0", "CPU 2", "CPU 10"]);
        assert.equal(formatSensorValue("freq", "input", 3400, false), "3400 MHz");
        assert.equal(chipDisplayName("cpufreq-virtual-0"), "CPU frequency");
        assert.equal(historyMetric("cpufreq-virtual-0", chip, "CPU 0", "freq"), null, "no history");
        assert.deepEqual(issues, [{ source: "CPU frequency", reason: "The frequency of these CPUs could not be read: 3" }],
                         "an unreadable CPU is reported, not left out silently");

        const none = parseCpufreq("none\n");
        assert.deepEqual(none.data, {}, "no cpufreq");
        assert.ok(none.issues[0].reason.includes("no cpufreq driver"), "no cpufreq is explained");
        assert.deepEqual(parseCpufreq(""), { data: {}, issues: [] });
    });

    QUnit.test("CPUFREQ_SCRIPT", assert => {
        const root = fakeTree({
            "devices/system/cpu/cpu0/cpufreq/scaling_cur_freq": "4600000\n",
            "devices/system/cpu/cpu1/cpufreq/scaling_cur_freq": "", // as if unreadable
            "devices/system/cpu/cpu2/": "", // offline, no cpufreq directory
            "devices/system/cpu/cpu3/cpufreq/scaling_cur_freq": "1200000", // no final newline
            "devices/system/cpu/cpufreq/": "", // the policies, not a CPU
        });
        try {
            const cpu = (n: number) => path.join(root, `devices/system/cpu/cpu${n}/cpufreq/scaling_cur_freq`);
            assert.equal(runScript(CPUFREQ_SCRIPT, { SYSFS: root }), `${cpu(0)}:4600000\n${cpu(1)}:\n${cpu(3)}:1200000\n`);
            assert.equal(runScript(CPUFREQ_SCRIPT, { SYSFS: path.join(root, "missing") }), "none\n");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

QUnit.module("disks", () => {
    QUnit.test("smartTemperature", assert => {
        assert.equal(smartTemperature({ temperature: { current: 38 } }), 38);
        assert.equal(smartTemperature({ nvme_smart_health_information_log: { temperature: 41 } }), 41);
        assert.equal(smartTemperature({ ata_smart_attributes: { table: [{ id: 194, raw: { value: 0x2d00140021 } }] } }), 33,
                     "attribute 194 packs min/max in its high bytes");
        assert.equal(smartTemperature({ ata_smart_attributes: { table: [{ id: 190, raw: { value: 29 } }] } }), 29);
        assert.equal(smartTemperature({}), undefined);
    });

    QUnit.test("smartChipName", assert => {
        assert.equal(smartChipName("/dev/sda", "sat"), "smart-sda");
        assert.equal(smartChipName("/dev/sda", "auto"), "smart-sda");
        assert.equal(smartChipName("/dev/nvme0", "nvme"), "smart-nvme0");
        assert.equal(smartChipName("/dev/bus/0", "megaraid,3"), "smart-bus0-megaraid3", "drives behind a RAID controller stay apart");
    });

    QUnit.test("smartIssue", assert => {
        const standby = { smartctl: { messages: [{ string: "Device is in STANDBY mode, exit(2)", severity: "information" }] } };
        assert.equal(smartIssue(standby), "Asleep (STANDBY): not read, so as not to wake it up.");
        const denied = { smartctl: { messages: [{ string: "Smartctl open device: /dev/sdc failed: Permission denied", severity: "error" }] } };
        assert.equal(smartIssue(denied), "Smartctl open device: /dev/sdc failed: Permission denied");
        assert.equal(smartIssue({ model_name: "QEMU HARDDISK" }), "smartctl reports no temperature for this drive.");
    });

    QUnit.test("parseDisks", assert => {
        const output = [
            "\x1edrive\t/dev/sda\tauto",
            JSON.stringify({ model_name: "WDC WD40EFRX ", serial_number: "WD-123", temperature: { current: 35 } }),
            "\x1edrive\t/dev/sdb\tauto",
            JSON.stringify({ smartctl: { messages: [{ string: "Device is in STANDBY mode, exit(2)", severity: "information" }] } }),
            "\x1edrive\t/dev/sdc\tauto",
            "smartctl 6.6: unknown option -- j",
            "\x1edrive\t/dev/bus/0\tmegaraid,1",
            JSON.stringify({ model_name: "SEAGATE ST600", temperature: { current: 40 } }),
            "",
        ].join("\n");
        const { data, issues } = parseDisks(output);
        assert.deepEqual(Object.keys(data), ["smart-sda", "smart-bus0-megaraid1"], "drives without a temperature have no chip");
        assert.deepEqual(data["smart-sda"], { Adapter: "/dev/sda (WD-123)", "WDC WD40EFRX": { temp1_input: 35 } });
        assert.equal(data["smart-bus0-megaraid1"].Adapter, "/dev/bus/0");
        assert.equal(chipDisplayName("smart-sda"), "Disk");
        assert.equal(historyMetric("smart-sda", data["smart-sda"], "WDC WD40EFRX", "temp"), null, "no history");
        assert.deepEqual(issues.map(i => i.source), ["Disk /dev/sdb", "Disk /dev/sdc"], "but they are explained");
        assert.ok(issues[0].reason.startsWith("Asleep (STANDBY)"));
        assert.ok(issues[1].reason.includes("smartmontools 7.0") && issues[1].reason.includes("unknown option"));
        assert.deepEqual(parseDisks(""), { data: {}, issues: [] }, "no drive to read");

        const missing = parseDisks("\x1enosmartctl\t/dev/sda\n\x1enosmartctl\t/dev/sdb\n");
        assert.deepEqual(missing.issues.map(i => i.source), ["Disks"]);
        assert.ok(missing.issues[0].reason.includes("not installed") && missing.issues[0].reason.endsWith("/dev/sda, /dev/sdb"));
        assert.ok(parseDisks("\x1escanfailed\nsome error\n").issues[0].reason.endsWith("some error"));
    });

    QUnit.test("DISKS_SCRIPT", assert => {
        const root = fakeTree({
            // sda: SATA without drivetemp; sdb: with drivetemp; nvme0: with its hwmon sensor
            "class/block/sda/device/vendor": "ATA     \n",
            "class/block/sdb/device/hwmon/hwmon3/name": "drivetemp\n",
            "class/nvme/nvme0/hwmon2/name": "nvme\n",
            "block/sda/removable": "0\n",
            "block/sda/device/vendor": "ATA     \n",
            "block/sdb/removable": "0\n",
            "block/sdb/device/hwmon/hwmon3/name": "drivetemp\n",
            "block/sdc/removable": "1\n", // a card reader
            "block/sdd/removable": "0\n",
            "block/sdd/device/vendor": "QEMU    \n", // a virtual disk
            // nvme1: without hwmon sensor; nvme2: a virtual one
            "class/nvme/nvme1/model": "Samsung SSD 980\n",
            "class/nvme/nvme2/model": "QEMU NVMe Ctrl\n",
            "block/nvme0n1/removable": "0\n", // namespaces are not listed, their controllers are
        });
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sensors-bin-"));
        const log = path.join(bin, "calls");
        const smartctl = path.join(bin, "smartctl");
        fs.writeFileSync(smartctl, [
            "#!/bin/sh",
            `echo "$*" >> '${log}'`,
            "if [ \"$1\" = --scan ]; then",
            "    echo '/dev/sda -d scsi # /dev/sda, SCSI device'",
            "    echo '/dev/sdb -d scsi # /dev/sdb, SCSI device'",
            "    echo '/dev/nvme0 -d nvme # /dev/nvme0, NVMe device'",
            "    echo '/dev/bus/0 -d megaraid,1 # /dev/bus/0 [megaraid_disk_01], SCSI device'",
            "    exit 0",
            "fi",
            "cat > /dev/null", // smartctl must not swallow the list of drives
            "echo '{\"temperature\": {\"current\": 30}}'",
            "exit 2",
        ].join("\n"), { mode: 0o755 });
        try {
            const env = { SYSFS: root, PATH: `${bin}:${process.env.PATH}` };
            const output = runScript(DISKS_SCRIPT, env);
            const calls = fs.readFileSync(log, "utf8").split("\n").filter(line => !line.startsWith("--scan"));
            assert.deepEqual(calls.slice(0, 2), [
                "-n standby -i -A -j -d auto /dev/sda",
                "-n standby -i -A -j -d megaraid,1 /dev/bus/0",
            ], "SATA drives are autodetected, drives with a hwmon sensor are skipped");
            assert.deepEqual(Object.keys(parseDisks(output).data), ["smart-sda", "smart-bus0-megaraid1"]);

            // without smartctl: the drives without a hwmon sensor, but not removable or virtual ones
            fs.renameSync(smartctl, `${smartctl}.off`);
            const missing = runScript(DISKS_SCRIPT, { SYSFS: root, PATH: `${bin}:/usr/bin:/bin` });
            assert.equal(missing, "\x1enosmartctl\t/dev/sda\n\x1enosmartctl\t/dev/nvme1\n");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
            fs.rmSync(bin, { recursive: true, force: true });
        }
    });
});

QUnit.module("sources", () => {
    QUnit.test("errorMessage", assert => {
        assert.equal(errorMessage({ message: "nvidia-smi failed\n", problem: "internal-error" }), "nvidia-smi failed");
        assert.equal(errorMessage({ problem: "access-denied" }), "access-denied");
        assert.equal(errorMessage(new Error("boom")), "boom");
        assert.equal(errorMessage("text"), "text");
    });
});
