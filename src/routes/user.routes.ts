import { Router, type Request, type Response } from "express";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { authenticate } from "../middleware/auth.middleware";
import { asyncHandler } from "../middleware/error.middleware";
import { supportReportUserLimiter } from "../middleware/rate-limit.middleware";
import { validateBody } from "../middleware/validation.middleware";
import { db, pool } from "../db/index";
import {
  notificationSettings,
  supportReports,
  userDevices,
} from "../db/schema";
import ApiResponse from "../utils/response";

const reportProblemSchema = z.object({
  category: z
    .string()
    .trim()
    .min(1, "Category is required")
    .max(50, "Category is too long")
    .default("other"),
  subject: z
    .string()
    .trim()
    .min(3, "Subject must be at least 3 characters")
    .max(150, "Subject must be 150 characters or less"),
  description: z
    .string()
    .trim()
    .min(10, "Please describe the problem in at least 10 characters")
    .max(2000, "Description must be 2000 characters or less"),
});

let supportTableReadyPromise: Promise<void> | null = null;
async function ensureSupportReportsTable(): Promise<void> {
  if (!supportTableReadyPromise) {
    supportTableReadyPromise = pool
      .query(`
        CREATE TABLE IF NOT EXISTS support_reports (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          category varchar(50) NOT NULL,
          subject varchar(150) NOT NULL,
          description text NOT NULL,
          status varchar(20) NOT NULL DEFAULT 'open',
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS support_reports_user_id_idx ON support_reports(user_id);
        CREATE INDEX IF NOT EXISTS support_reports_status_idx ON support_reports(status);
        CREATE INDEX IF NOT EXISTS support_reports_created_at_idx ON support_reports(created_at);
      `)
      .then(() => undefined)
      .catch((error) => {
        supportTableReadyPromise = null;
        throw error;
      });
  }
  return supportTableReadyPromise;
}

const router = Router();

// Protect all user device routes with JWT authentication
router.use(authenticate);

/**
 * @swagger
 * tags:
 *   - name: Users
 *     description: User device and push notification management
 */

/**
 * @swagger
 * /api/v1/users/push-token:
 *   post:
 *     summary: Register or update device push token for the authenticated user
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [pushToken]
 *             properties:
 *               pushToken:
 *                 type: string
 *                 description: FCM or APNs device push token
 *                 example: "fcm_token_xyz123"
 *               platform:
 *                 type: string
 *                 enum: [android, ios]
 *                 default: android
 *                 example: "android"
 *     responses:
 *       200:
 *         description: Push token registered successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: "Push token registered successfully"
 *       400:
 *         description: pushToken is required
 *       401:
 *         description: Unauthorized
 */
router.post(
  "/push-token",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      return ApiResponse.error(res, {
        statusCode: 401,
        message: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    const { pushToken, platform = "android" } = req.body as {
      pushToken?: string;
      platform?: string;
    };

    if (!pushToken || typeof pushToken !== "string" || !pushToken.trim()) {
      return ApiResponse.error(res, {
        statusCode: 400,
        message: "pushToken is required",
        code: "VALIDATION_ERROR",
      });
    }

    const normalizedToken = pushToken.trim();

    await db
      .insert(userDevices)
      .values({
        userId,
        deviceToken: normalizedToken,
        platform,
        lastActiveAt: new Date(),
        revokedAt: null,
      })
      .onConflictDoUpdate({
        target: userDevices.deviceToken,
        set: {
          userId,
          platform,
          lastActiveAt: new Date(),
          revokedAt: null,
        },
      });

    return ApiResponse.success(res, {
      message: "Push token registered successfully",
      data: { success: true },
    });
  })
);

/**
 * GET /api/v1/users/notification-settings
 * Retrieve notification channel preferences for the authenticated user
 */
router.get(
  "/notification-settings",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      return ApiResponse.error(res, {
        statusCode: 401,
        message: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    const [settings] = await db
      .select()
      .from(notificationSettings)
      .where(eq(notificationSettings.userId, userId))
      .limit(1);

    return ApiResponse.success(res, {
      message: "Notification settings retrieved successfully",
      data: {
        pushEnabled: settings?.pushEnabled ?? true,
        newMatches: settings?.newMatches ?? true,
        newMessages: settings?.newMessages ?? true,
        newLikes: settings?.newLikes ?? true,
        marketing: settings?.marketing ?? false,
      },
    });
  })
);

/**
 * PATCH /api/v1/users/notification-settings
 * Update notification channel preferences in notification_settings table
 */
router.patch(
  "/notification-settings",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      return ApiResponse.error(res, {
        statusCode: 401,
        message: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    const body = req.body as Partial<{
      pushEnabled: boolean;
      newMatches: boolean;
      newMessages: boolean;
      newLikes: boolean;
      marketing: boolean;
    }>;

    const now = new Date();
    const values = {
      ...(typeof body.pushEnabled === "boolean" ? { pushEnabled: body.pushEnabled } : {}),
      ...(typeof body.newMatches === "boolean" ? { newMatches: body.newMatches } : {}),
      ...(typeof body.newMessages === "boolean" ? { newMessages: body.newMessages } : {}),
      ...(typeof body.newLikes === "boolean" ? { newLikes: body.newLikes } : {}),
      ...(typeof body.marketing === "boolean" ? { marketing: body.marketing } : {}),
      updatedAt: now,
    };

    const [saved] = await db
      .insert(notificationSettings)
      .values({
        userId,
        pushEnabled: body.pushEnabled ?? true,
        newMatches: body.newMatches ?? true,
        newMessages: body.newMessages ?? true,
        newLikes: body.newLikes ?? true,
        marketing: body.marketing ?? false,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: notificationSettings.userId,
        set: values,
      })
      .returning();

    return ApiResponse.success(res, {
      message: "Notification settings updated successfully",
      data: {
        pushEnabled: saved.pushEnabled,
        newMatches: saved.newMatches,
        newMessages: saved.newMessages,
        newLikes: saved.newLikes,
        marketing: saved.marketing,
      },
    });
  })
);

/**
 * POST /api/v1/users/report-problem
 * Submit a support/problem report from Settings -> Report a Problem
 */
router.post(
  "/report-problem",
  supportReportUserLimiter,
  validateBody(reportProblemSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      return ApiResponse.error(res, {
        statusCode: 401,
        message: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    await ensureSupportReportsTable();

    const { category, subject, description } = req.body as z.infer<
      typeof reportProblemSchema
    >;

    const [created] = await db
      .insert(supportReports)
      .values({
        userId,
        category,
        subject,
        description,
        status: "open",
      })
      .returning();

    return ApiResponse.success(res, {
      statusCode: 201,
      message: "Your report has been submitted to our support team.",
      data: {
        id: created.id,
        category: created.category,
        subject: created.subject,
        description: created.description,
        status: created.status,
        createdAt: created.createdAt,
      },
    });
  })
);

/**
 * GET /api/v1/users/report-problem
 * Retrieve problem reports submitted by the authenticated user
 */
router.get(
  "/report-problem",
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user?.id;
    if (!userId) {
      return ApiResponse.error(res, {
        statusCode: 401,
        message: "Unauthorized",
        code: "UNAUTHORIZED",
      });
    }

    await ensureSupportReportsTable();

    const items = await db
      .select({
        id: supportReports.id,
        category: supportReports.category,
        subject: supportReports.subject,
        description: supportReports.description,
        status: supportReports.status,
        createdAt: supportReports.createdAt,
      })
      .from(supportReports)
      .where(eq(supportReports.userId, userId))
      .orderBy(desc(supportReports.createdAt));

    return ApiResponse.success(res, {
      statusCode: 200,
      message: "Problem reports retrieved successfully",
      data: items,
    });
  })
);

export default router;
