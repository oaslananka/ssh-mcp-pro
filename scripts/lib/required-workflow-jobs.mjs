export function validateContextsMatchWorkflowJobs(
  path,
  contexts,
  workflowJobNames,
  ci,
  externalStatusContexts,
) {
  const nodeMajors = [...ci.matchAll(/^\s+node_major: (\d+)$/gmu)].map((match) => match[1]);
  for (const context of contexts) {
    if (externalStatusContexts.has(context)) continue;
    const matchingJobs = workflowJobNames.filter((job) =>
      workflowJobNameMatchesContext(job.name, context, nodeMajors),
    );
    if (matchingJobs.length === 0) {
      throw new Error(`${path} references ${context}, but no protected workflow job matches.`);
    }
    for (const job of matchingJobs) {
      if (job.name.includes("${{ matrix.") && job.hasCondition) {
        throw new Error(
          `${path}: ${context}: required matrix job must not have a job-level condition.`,
        );
      }
    }
  }
}

export function extractJobNames(workflow) {
  const names = [];
  let inJobs = false;
  let currentJob;

  for (const line of workflow.split("\n")) {
    if (!inJobs) {
      inJobs = line === "jobs:";
      continue;
    }

    const jobId = jobIdFromLine(line);
    if (jobId) {
      appendResolvedJobName(names, currentJob);
      currentJob = { id: jobId, name: undefined, hasCondition: false };
      continue;
    }

    if (currentJob && line.startsWith("    if:")) currentJob.hasCondition = true;
    const jobName = jobNameFromLine(line);
    if (currentJob && !currentJob.name && jobName) {
      currentJob.name = jobName;
    }
  }

  appendResolvedJobName(names, currentJob);
  return names;
}

function appendResolvedJobName(names, job) {
  if (job) {
    names.push({ name: job.name ?? job.id, hasCondition: job.hasCondition });
  }
}

function jobIdFromLine(line) {
  if (!line.startsWith("  ") || line.startsWith("    ")) {
    return undefined;
  }
  const separator = line.indexOf(":", 2);
  if (separator < 3) {
    return undefined;
  }
  const id = line.slice(2, separator);
  return /^[a-zA-Z0-9_-]+$/u.test(id) ? id : undefined;
}

function jobNameFromLine(line) {
  const prefix = "    name:";
  if (!line.startsWith(prefix)) {
    return undefined;
  }
  const value = line.slice(prefix.length).trim();
  return value ? unquoteYamlScalar(value) : undefined;
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  const first = trimmed.at(0);
  const last = trimmed.at(-1);
  const isQuoted =
    trimmed.length >= 2 && ((first === '"' && last === '"') || (first === "'" && last === "'"));
  return isQuoted ? trimmed.slice(1, -1) : trimmed;
}

function workflowJobNameMatchesContext(jobName, context, nodeMajors) {
  if (jobName === context) {
    return true;
  }

  const token = "${{ matrix.node_major }}";
  if (!jobName.includes(token)) {
    return false;
  }

  const [prefix, suffix] = jobName.split(token);
  const matrixValue = context.slice(prefix.length, context.length - suffix.length);
  return context.startsWith(prefix) && context.endsWith(suffix) && nodeMajors.includes(matrixValue);
}
