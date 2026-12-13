"use strict";

const { readQoderCliCredentials, normalizeQoderCliUsage, fetchQoderCliLimits } = require("./qoder-cli-limits");

const CN = {
  name: "Qoder CN",
  api: "https://openapi.qoder.com.cn",
  envPrefix: "QODERCN",
  directory: ".qoder-cn",
};

module.exports = {
  readQoderCnCliCredentials: (options) => readQoderCliCredentials(options, CN),
  normalizeQoderCnCliUsage: (response, normalizeRpcUsage) => normalizeQoderCliUsage(response, normalizeRpcUsage, CN),
  fetchQoderCnCliLimits: (options) => fetchQoderCliLimits(options, CN),
};
