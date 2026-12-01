/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * A discreet, folded list of the reasons why some sources of sensors that
 * lm-sensors misses (NVIDIA GPUs, RAPL, cpufreq, smartctl) gave nothing, so
 * that a missing chip is explained rather than silently left out.
 */

import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection/index.js";
import cockpit from "cockpit";
import React from "react";

import type { SourceIssue } from "./sources";

export const SourceIssues = ({ issues }: { issues: SourceIssue[] }) => {
    if (issues.length === 0)
        return null;

    return (
        <ExpandableSection
            className="sensors-source-issues"
            toggleText={cockpit.format(cockpit.ngettext("$0 sensor source not read", "$0 sensor sources not read", issues.length), issues.length)}
        >
            <ul>
                {issues.map(issue => (
                    <li key={`${issue.source}\n${issue.reason}`}>
                        <span className="sensors-source-issues-source">{issue.source}</span>
                        {`: ${issue.reason}`}
                    </li>
                ))}
            </ul>
        </ExpandableSection>
    );
};
