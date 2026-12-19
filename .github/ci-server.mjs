// Run the built stdio server without a TestRail account or a network request.
process.env.TESTRAIL_INSTANCE_URL = "https://example.invalid";
process.env.TESTRAIL_USERNAME = "ci@example.invalid";
process.env.TESTRAIL_API_KEY = "unused";

globalThis.fetch = async (url) => {
    if (String(url) === "https://example.invalid/index.php?/api/v2/get_version") {
        return Response.json({ version: "0.0.0" });
    }
    throw new Error("Unexpected request during tool discovery");
};

await import("../dist/index.js");
