export const NAMING_PREFIX = "pdf-archive";
export const SUBDOMAIN = "pdf.nemoto.click";

export const PRIMARY_REGION = "ap-northeast-1";
export const CERTIFICATE_REGION = "us-east-1";

// Shared between the CDK stack (IAM scoping, custom-resource seeding) and
// the Lambdas that read/write these keys.
export const MANIFEST_KEY = "manifest.json";
export const OBJECTS_PREFIX = "objects/";
export const PDF_CONTENT_TYPE = "application/pdf";

// Read by delete-pdf at runtime instead of being passed in as an env var or
// IAM resource: referencing the distribution's ID from that function would
// make the stack circular (see docs/delete-pdf-design.md decision 3).
export const DISTRIBUTION_ID_PARAMETER_NAME = `/${NAMING_PREFIX}/distribution-id`;
