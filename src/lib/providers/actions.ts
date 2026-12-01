"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { notifyProviderApplication } from "@/lib/email/notifications";
import { LEGAL_AGREEMENTS } from "@/lib/legal/agreements";
import { requireActionRole } from "./data";
import {
  isClearlyRestrictedProviderService,
  restrictedProviderServiceMessage,
} from "./service-policy";
import type { ProviderActionState } from "./types";

const optionalInteger = (minimum: number, maximum: number, label: string) =>
  z.preprocess(
    (value) => (value === "" || value === null ? null : Number(value)),
    z
      .number({ error: `${label} must be a number.` })
      .int(`${label} must be a whole number.`)
      .min(minimum, `${label} must be at least ${minimum}.`)
      .max(maximum, `${label} must be ${maximum} or less.`)
      .nullable(),
  );

const detailsSchema = z.object({
  businessName: z.string().trim().max(100, "Use 100 characters or fewer."),
  headline: z
    .string()
    .trim()
    .min(10, "Write at least 10 characters.")
    .max(120, "Use 120 characters or fewer."),
  bio: z
    .string()
    .trim()
    .min(80, "Write at least 80 characters so customers understand your work.")
    .max(2000, "Use 2,000 characters or fewer."),
  yearsExperience: optionalInteger(0, 80, "Years of experience"),
  serviceArea: z
    .string()
    .trim()
    .min(2, "Enter the city, county, or area you serve.")
    .max(160, "Use 160 characters or fewer."),
  travelRadiusMiles: optionalInteger(0, 250, "Travel radius"),
});

const serviceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Enter a service name.")
    .max(80, "Use 80 characters or fewer."),
  description: z
    .string()
    .trim()
    .max(500, "Use 500 characters or fewer."),
  pricingType: z.enum(["hourly", "fixed", "starting_at", "quote"]),
  price: z.string().trim(),
  servicePolicyConfirmation: z.literal("accepted"),
});

const uploadPathSchema = z
  .string()
  .trim()
  .min(3)
  .max(500)
  .regex(/^[0-9a-f-]{36}\/[A-Za-z0-9._-]+$/i);

const photoSchema = z.object({
  storagePath: uploadPathSchema,
  caption: z.string().trim().max(160, "Use 160 characters or fewer."),
});

const credentialSchema = z
  .object({
    credentialType: z.enum([
      "license",
      "insurance",
      "certification",
      "identity",
      "background_check",
      "other",
    ]),
    title: z
      .string()
      .trim()
      .min(2, "Enter a credential title.")
      .max(120, "Use 120 characters or fewer."),
    issuer: z.string().trim().max(120, "Use 120 characters or fewer."),
    credentialNumber: z
      .string()
      .trim()
      .max(120, "Use 120 characters or fewer."),
    expiresOn: z
      .string()
      .trim()
      .refine(
        (value) => value === "" || /^\d{4}-\d{2}-\d{2}$/.test(value),
        "Enter a valid expiration date.",
      ),
    documentPath: uploadPathSchema,
  })
  .superRefine((credential, context) => {
    if (!["license", "insurance"].includes(credential.credentialType)) return;

    if (!credential.issuer) {
      context.addIssue({
        code: "custom",
        path: ["issuer"],
        message: credential.credentialType === "license" ? "Enter the organization that issued the license." : "Enter the insurance carrier.",
      });
    }

    if (credential.credentialType !== "insurance") return;

    if (!credential.expiresOn) {
      context.addIssue({
        code: "custom",
        path: ["expiresOn"],
        message: "Enter the insurance expiration date.",
      });
    } else if (credential.expiresOn < new Date().toISOString().slice(0, 10)) {
      context.addIssue({
        code: "custom",
        path: ["expiresOn"],
        message: "Upload a current, unexpired insurance policy.",
      });
    }
  });

const reviewSchema = z.object({
  providerId: z.uuid("Invalid provider account."),
  decision: z.enum(["approved", "rejected"]),
  notes: z.string().trim().max(2000, "Use 2,000 characters or fewer."),
});

const credentialReviewSchema = z.object({
  credentialId: z.uuid("Invalid credential."),
  decision: z.enum(["approved", "rejected"]),
  notes: z.string().trim().max(1000, "Use 1,000 characters or fewer."),
});

const serviceCredentialReviewSchema = z.object({
  serviceId: z.uuid("Invalid service."),
  serviceUpdatedAt: z.iso.datetime({ offset: true }),
  profileUpdatedAt: z.iso.datetime({ offset: true }),
  licenseRequirement: z.enum(["required", "not_required"], {
    error: "Choose the license requirement for this service and area.",
  }),
  insuranceRequirement: z.enum(["required", "not_required"], {
    error: "Choose the insurance requirement for this service and area.",
  }),
  licenseCredentialIds: z.array(z.uuid()).max(100),
  insuranceCredentialIds: z.array(z.uuid()).max(100),
  scopeConfirmed: z.literal("confirmed", {
    error: "Confirm that you checked both requirements and reviewed any required documents.",
  }),
}).superRefine((review, context) => {
  if (review.licenseRequirement === "required" && review.licenseCredentialIds.length === 0) {
    context.addIssue({
      code: "custom",
      path: ["licenseCredentialIds"],
      message: "Select at least one reviewed license for this service.",
    });
  }
  if (review.insuranceRequirement === "required" && review.insuranceCredentialIds.length === 0) {
    context.addIssue({
      code: "custom",
      path: ["insuranceCredentialIds"],
      message: "Select at least one reviewed insurance document for this service.",
    });
  }
});

function databaseMessage(message?: string) {
  const normalized = message?.toLowerCase() ?? "";
  if (normalized.includes("provider_services_provider_id_name_key")) {
    return "You already added a service with that name.";
  }
  if (
    normalized.includes("complete your") ||
    normalized.includes("add at least") ||
    normalized.includes("not submitted") ||
    normalized === "your provider application is already approved." ||
    normalized === "application submission is unavailable while your provider account is suspended." ||
    normalized === "your application is already under review." ||
    normalized.includes("clear review notes") ||
    normalized.includes("no longer complete") ||
    normalized.includes("provider agreement") ||
    normalized.includes("terms of service") ||
    normalized.includes("current insurance") ||
    normalized.includes("license credential needs") ||
    normalized.includes("license and insurance credentials need") ||
    normalized.includes("restricted service") ||
    normalized.includes("credential was not found") ||
    normalized.includes("required credentials for every active service") ||
    normalized.includes("credential decisions for every active service") ||
    normalized.includes("credential review")
  ) {
    return message?.replaceAll("Auxilium", "Auxillium") ?? "Complete the required sections and try again.";
  }
  if (
    normalized.includes("relation") ||
    normalized.includes("column") ||
    normalized.includes("function")
  ) {
    return "The provider onboarding migration must be installed in Supabase first.";
  }
  return "We could not save that change. Please try again.";
}

function serviceCredentialReviewMessage(message: string) {
  const expected = [
    "Only administrators can review service credentials.",
    "Choose whether this service requires a license.",
    "Choose whether this service requires insurance.",
    "Credential selections cannot contain empty values.",
    "Select at least one approved insurance document",
    "Select at least one approved license",
    "Do not select license",
    "Do not select insurance",
    "Choose an active provider service",
    "This service changed",
    "Every selected license",
    "Every selected insurance",
    "Provider profile details were not found.",
    "This provider profile changed",
    "The service credential review could not be recorded",
  ];
  return expected.some((prefix) => message.startsWith(prefix))
    ? message
    : "We could not save the service credential review. Reload and try again.";
}

function success(message: string): ProviderActionState {
  return { status: "success", message };
}

function failure(message: string): ProviderActionState {
  return { status: "error", message };
}

function priceInCents(pricingType: string, price: string) {
  if (pricingType === "quote") {
    return { value: null };
  }

  const amount = Number(price);
  if (!Number.isFinite(amount) || amount < 1 || amount > 1000000) {
    return { error: "Enter a price between $1 and $1,000,000." };
  }

  return { value: Math.round(amount * 100) };
}

export async function saveProviderDetails(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = detailsSchema.safeParse({
    businessName: formData.get("businessName"),
    headline: formData.get("headline"),
    bio: formData.get("bio"),
    yearsExperience: formData.get("yearsExperience"),
    serviceArea: formData.get("serviceArea"),
    travelRadiusMiles: formData.get("travelRadiusMiles"),
  });

  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { error } = await supabase
      .from("provider_details")
      .update({
        business_name: parsed.data.businessName,
        headline: parsed.data.headline,
        bio: parsed.data.bio,
        years_experience: parsed.data.yearsExperience,
        service_area: parsed.data.serviceArea,
        travel_radius_miles: parsed.data.travelRadiusMiles,
      })
      .eq("provider_id", userId);

    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/provider", "layout");
    return success("Profile introduction saved.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to save profile.");
  }
}

export async function addProviderService(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = serviceSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
    pricingType: formData.get("pricingType"),
    price: formData.get("price"),
    servicePolicyConfirmation: formData.get("servicePolicyConfirmation"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }

  if (
    isClearlyRestrictedProviderService(
      parsed.data.name,
      parsed.data.description,
    )
  ) {
    return failure(restrictedProviderServiceMessage);
  }

  const price = priceInCents(parsed.data.pricingType, parsed.data.price);
  if (price.error) {
    return { status: "error", fieldErrors: { price: [price.error] } };
  }

  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { error } = await supabase.from("provider_services").insert({
      provider_id: userId,
      name: parsed.data.name,
      description: parsed.data.description,
      pricing_type: parsed.data.pricingType,
      price_cents: price.value,
      is_active: true,
    });

    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/provider", "layout");
    return success("Service added.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to add service.");
  }
}

export async function updateProviderService(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const serviceId = z.uuid().safeParse(formData.get("serviceId"));
  const parsed = serviceSchema.safeParse({
    name: formData.get("name"),
    description: formData.get("description"),
    pricingType: formData.get("pricingType"),
    price: formData.get("price"),
    servicePolicyConfirmation: formData.get("servicePolicyConfirmation"),
  });
  if (!serviceId.success) return failure("Choose a saved service to edit.");
  if (!parsed.success) return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  if (isClearlyRestrictedProviderService(parsed.data.name, parsed.data.description)) {
    return failure(restrictedProviderServiceMessage);
  }
  const price = priceInCents(parsed.data.pricingType, parsed.data.price);
  if (price.error) return { status: "error", fieldErrors: { price: [price.error] } };
  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { data, error } = await supabase.from("provider_services")
      .update({ name: parsed.data.name, description: parsed.data.description,
        pricing_type: parsed.data.pricingType, price_cents: price.value })
      .eq("id", serviceId.data).eq("provider_id", userId).select("id").maybeSingle();
    if (error) return failure(databaseMessage(error.message));
    if (!data) return failure("This service is unavailable. Reload your services and try again.");
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/providers", "layout");
    return success("Service saved. Changed services need Auxillium review before new bookings.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to save service.");
  }
}

export async function setProviderServiceActive(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const serviceId = z.uuid().safeParse(formData.get("serviceId"));
  const isActive = z.enum(["true", "false"]).safeParse(formData.get("isActive"));
  if (!serviceId.success || !isActive.success) return failure("Choose a saved service to update.");
  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { data, error } = await supabase.from("provider_services")
      .update({ is_active: isActive.data === "true" })
      .eq("id", serviceId.data).eq("provider_id", userId).select("id").maybeSingle();
    if (error) return failure(databaseMessage(error.message));
    if (!data) return failure("This service is unavailable. Reload your services and try again.");
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/providers", "layout");
    return success(isActive.data === "true"
      ? "Service restored. Submit it for Auxillium review before accepting new bookings."
      : "Service archived. Existing bookings and payment records are kept.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to update service.");
  }
}

export async function saveProviderAvailability(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const rows = Array.from({ length: 7 }, (_, weekday) => {
    const isAvailable = formData.get(`available_${weekday}`) === "on";
    const startTime = String(formData.get(`start_${weekday}`) ?? "");
    const endTime = String(formData.get(`end_${weekday}`) ?? "");
    return {
      weekday,
      isAvailable,
      startTime: isAvailable ? startTime : null,
      endTime: isAvailable ? endTime : null,
    };
  });

  for (const row of rows) {
    if (
      row.isAvailable &&
      (!/^\d{2}:\d{2}$/.test(row.startTime ?? "") ||
        !/^\d{2}:\d{2}$/.test(row.endTime ?? "") ||
        (row.startTime ?? "") >= (row.endTime ?? ""))
    ) {
      return failure("Each available day needs a valid start time before its end time.");
    }
  }

  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { error } = await supabase.from("provider_availability").upsert(
      rows.map((row) => ({
        provider_id: userId,
        weekday: row.weekday,
        is_available: row.isAvailable,
        start_time: row.startTime,
        end_time: row.endTime,
      })),
      { onConflict: "provider_id,weekday" },
    );

    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/provider", "layout");
    return success("Availability saved.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to save availability.");
  }
}

async function storageObjectExists(
  bucket: "provider-photos" | "provider-credentials",
  path: string,
) {
  const { supabase, userId } = await requireActionRole("provider");
  if (!path.startsWith(`${userId}/`)) {
    return { supabase, userId, exists: false };
  }
  const fileName = path.slice(userId.length + 1);
  const { data, error } = await supabase.storage
    .from(bucket)
    .list(userId, { search: fileName, limit: 10 });
  return {
    supabase,
    userId,
    exists: !error && Boolean(data?.some((file) => file.name === fileName)),
  };
}

export async function registerProviderPhoto(
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = photoSchema.safeParse({
    storagePath: formData.get("storagePath"),
    caption: formData.get("caption"),
  });
  if (!parsed.success) {
    return failure("The uploaded photo information is invalid.");
  }

  try {
    const context = await storageObjectExists(
      "provider-photos",
      parsed.data.storagePath,
    );
    if (!context.exists) return failure("The photo upload could not be verified.");

    const { error } = await context.supabase.from("provider_photos").insert({
      provider_id: context.userId,
      storage_path: parsed.data.storagePath,
      caption: parsed.data.caption,
    });
    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/provider", "layout");
    return success("Photo added.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to add photo.");
  }
}

export async function registerProviderCredential(
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = credentialSchema.safeParse({
    credentialType: formData.get("credentialType"),
    title: formData.get("title"),
    issuer: formData.get("issuer"),
    credentialNumber: formData.get("credentialNumber"),
    expiresOn: formData.get("expiresOn"),
    documentPath: formData.get("documentPath"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: "Check the credential details and try again.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  }

  try {
    const context = await storageObjectExists(
      "provider-credentials",
      parsed.data.documentPath,
    );
    if (!context.exists) return failure("The credential upload could not be verified.");

    const { error } = await context.supabase
      .from("provider_credentials")
      .insert({
        provider_id: context.userId,
        credential_type: parsed.data.credentialType,
        title: parsed.data.title,
        issuer: parsed.data.issuer,
        credential_number: parsed.data.credentialNumber,
        expires_on: parsed.data.expiresOn || null,
        document_path: parsed.data.documentPath,
      });
    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/provider", "layout");
    return success("Credential submitted for review.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to add credential.");
  }
}

export async function updateProviderCredentialMetadata(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const credentialId = z.uuid().safeParse(formData.get("credentialId"));
  if (!credentialId.success) return failure("Choose a saved credential to edit.");
  try {
    const { supabase, userId } = await requireActionRole("provider");
    const current = await supabase.from("provider_credentials")
      .select("credential_type, document_path").eq("id", credentialId.data)
      .eq("provider_id", userId).maybeSingle();
    if (current.error || !current.data) return failure("This credential is unavailable. Reload and try again.");
    const parsed = credentialSchema.safeParse({
      credentialType: current.data.credential_type,
      documentPath: current.data.document_path,
      title: formData.get("title"), issuer: formData.get("issuer"),
      credentialNumber: formData.get("credentialNumber"), expiresOn: formData.get("expiresOn"),
    });
    if (!parsed.success) return { status: "error", message: "Check the credential details and try again.", fieldErrors: parsed.error.flatten().fieldErrors };
    const { data, error } = await supabase.from("provider_credentials")
      .update({ title: parsed.data.title, issuer: parsed.data.issuer,
        credential_number: parsed.data.credentialNumber, expires_on: parsed.data.expiresOn || null })
      .eq("id", credentialId.data).eq("provider_id", userId).select("id").maybeSingle();
    if (error) return failure(databaseMessage(error.message));
    if (!data) return failure("This credential is unavailable. Reload and try again.");
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/providers", "layout");
    return success("Credential details saved. Changed details need Auxillium review before use for new bookings.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to save credential.");
  }
}

export async function removeProviderUpload(formData: FormData) {
  const id = z.uuid().safeParse(formData.get("uploadId"));
  const kind = z.enum(["photo", "credential"]).safeParse(formData.get("kind"));
  if (!id.success || !kind.success) return;

  const { supabase, userId } = await requireActionRole("provider");
  if (kind.data === "credential") {
    // Invalidate the credential and its linked reviews before deleting the file.
    const { data, error } = await supabase
      .from("provider_credentials")
      .delete()
      .eq("id", id.data)
      .eq("provider_id", userId)
      .select("document_path")
      .maybeSingle();
    if (error || !data) return;

    await supabase.storage.from("provider-credentials").remove([data.document_path]);
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/providers", "layout");
    return;
  }

  const { data } = await supabase
    .from("provider_photos")
    .select("storage_path")
    .eq("id", id.data)
    .eq("provider_id", userId)
    .single();
  if (!data?.storage_path) return;
  const { error: storageError } = await supabase.storage
    .from("provider-photos")
    .remove([data.storage_path]);
  if (storageError) return;

  await supabase
    .from("provider_photos")
    .delete()
    .eq("id", id.data)
    .eq("provider_id", userId);
  revalidatePath("/dashboard/provider", "layout");
}

export async function reviewProviderServiceCredentials(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = serviceCredentialReviewSchema.safeParse({
    serviceId: formData.get("serviceId"),
    serviceUpdatedAt: formData.get("serviceUpdatedAt"),
    profileUpdatedAt: formData.get("profileUpdatedAt"),
    licenseRequirement: formData.get("licenseRequirement"),
    insuranceRequirement: formData.get("insuranceRequirement"),
    licenseCredentialIds: formData.getAll("licenseCredentialIds"),
    insuranceCredentialIds: formData.getAll("insuranceCredentialIds"),
    scopeConfirmed: formData.get("scopeConfirmed"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: "Check the service credential review and try again.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  }

  const {
    serviceId,
    serviceUpdatedAt,
    profileUpdatedAt,
    licenseRequirement,
    insuranceRequirement,
    licenseCredentialIds,
    insuranceCredentialIds,
  } = parsed.data;
  const requiresLicense = licenseRequirement === "required";
  const requiresInsurance = insuranceRequirement === "required";

  try {
    const { supabase } = await requireActionRole("admin");
    const { error } = await supabase.rpc("review_provider_service_credentials", {
      reviewed_service_id: serviceId,
      requires_license: requiresLicense,
      requires_insurance: requiresInsurance,
      selected_license_ids: requiresLicense ? [...new Set(licenseCredentialIds)] : [],
      selected_insurance_ids: requiresInsurance ? [...new Set(insuranceCredentialIds)] : [],
      expected_service_updated_at: serviceUpdatedAt,
      expected_profile_updated_at: profileUpdatedAt,
    });
    if (error) return failure(serviceCredentialReviewMessage(error.message));

    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/providers", "layout");
    return success("Service credential review saved.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to save the service credential review.");
  }
}

export async function submitProviderApplication(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  void _previousState;

  const legalConfirmation = z.literal("accepted").safeParse(
    formData.get("providerLegalConfirmation"),
  );
  if (!legalConfirmation.success) {
    return failure(
      "Review and accept the Provider Agreement and Provider Standards before submitting.",
    );
  }

  try {
    const { supabase, userId } = await requireActionRole("provider");
    const { data: submittedAt, error } = await supabase.rpc("submit_provider_application_attempt", {
      provider_legal_acknowledged: true,
      accepted_provider_agreement_version:
        LEGAL_AGREEMENTS.providerAgreement.version,
      accepted_provider_standards_version:
        LEGAL_AGREEMENTS.providerStandards.version,
    });
    if (error) return failure(databaseMessage(error.message));
    await notifyProviderApplication({
      providerId: userId,
      recipients: ["admin"],
      eventKey: `provider_application_submitted_${userId}_${submittedAt}`,
      subject: "A provider application is ready for review",
      heading: "Provider application submitted",
      message:
        "Review the provider profile, credentials, services, and availability in the admin dashboard.",
    });
    revalidatePath("/dashboard/provider", "layout");
    revalidatePath("/dashboard/admin", "layout");
    return success("Your application was submitted for admin review.");
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to submit application.");
  }
}

export async function reviewProviderApplication(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = reviewSchema.safeParse({
    providerId: formData.get("providerId"),
    decision: formData.get("decision"),
    notes: formData.get("notes"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  if (parsed.data.decision === "rejected" && parsed.data.notes.length < 10) {
    return {
      status: "error",
      fieldErrors: { notes: ["Explain what the provider needs to correct."] },
    };
  }

  try {
    const { supabase } = await requireActionRole("admin");
    const { error } = await supabase.rpc("review_provider_application", {
      reviewed_provider_id: parsed.data.providerId,
      review_decision: parsed.data.decision,
      review_notes: parsed.data.notes,
    });
    if (error) return failure(databaseMessage(error.message));
    await notifyProviderApplication({
      providerId: parsed.data.providerId,
      recipients: ["provider"],
      eventKey: `provider_application_${parsed.data.decision}_${parsed.data.providerId}`,
      subject: `Your Auxillium provider application was ${parsed.data.decision}`,
      heading:
        parsed.data.decision === "approved"
          ? "Your provider profile is approved"
          : "Your application needs changes",
      message:
        parsed.data.decision === "approved"
          ? "You can now appear in the marketplace and connect Stripe payouts."
          : "Open your provider dashboard to review the admin notes and update your application.",
    });
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/dashboard/provider", "layout");
    return success(
      parsed.data.decision === "approved"
        ? "Provider approved."
        : "Provider returned with review notes.",
    );
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Unable to review provider.");
  }
}

export async function reviewProviderCredential(
  _previousState: ProviderActionState,
  formData: FormData,
): Promise<ProviderActionState> {
  const parsed = credentialReviewSchema.safeParse({
    credentialId: formData.get("credentialId"),
    decision: formData.get("decision"),
    notes: formData.get("notes"),
  });
  if (!parsed.success) {
    return { status: "error", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  if (parsed.data.decision === "rejected" && parsed.data.notes.length < 10) {
    return {
      status: "error",
      fieldErrors: {
        notes: ["Explain what the provider needs to correct."],
      },
    };
  }

  try {
    const { supabase } = await requireActionRole("admin");
    const { error } = await supabase.rpc("review_provider_credential", {
      reviewed_credential_id: parsed.data.credentialId,
      review_decision: parsed.data.decision,
      review_notes: parsed.data.notes,
    });
    if (error) return failure(databaseMessage(error.message));
    revalidatePath("/dashboard/admin", "layout");
    revalidatePath("/dashboard/provider", "layout");
    return success(
      parsed.data.decision === "approved"
        ? "Credential approved."
        : "Credential returned with review notes.",
    );
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : "Unable to review credential.",
    );
  }
}
