import { Router } from "express";
import AccountController from "../controllers/account.controller";
import { authenticate } from "../middleware/auth.middleware";
import { asyncHandler } from "../middleware/error.middleware";
import {
  otpSendIpLimiter,
  otpVerifyIpLimiter,
  accountDeactivateUserLimiter,
} from "../middleware/rate-limit.middleware";
import { validateBody } from "../middleware/validation.middleware";
import { confirmAccountDeletionSchema } from "../validation";

const router = Router();

router.use(authenticate);

/**
 * @swagger
 * tags:
 *   - name: Account
 *     description: Account management (deactivation and deletion)
 */

/**
 * @swagger
 * /api/v1/account/deactivate:
 *   post:
 *     summary: Deactivate account (scheduled for deletion in 30 days)
 *     tags: [Account]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Account deactivated successfully
 *       401:
 *         description: Unauthorized
 */
router.post("/deactivate", accountDeactivateUserLimiter, asyncHandler(AccountController.deactivate));

/**
 * @swagger
 * /api/v1/account/deletion-otp:
 *   post:
 *     summary: Request OTP for permanent account deletion
 *     tags: [Account]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Deletion OTP sent to registered phone number
 *       401:
 *         description: Unauthorized
 */
router.post(
  "/deletion-otp",
  otpSendIpLimiter,
  asyncHandler(AccountController.requestDeletionOtp),
);

/**
 * @swagger
 * /api/v1/account/delete:
 *   post:
 *     summary: Confirm and permanently delete account using OTP
 *     tags: [Account]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [otp]
 *             properties:
 *               otp:
 *                 type: string
 *                 example: "1234"
 *     responses:
 *       200:
 *         description: Account permanently deleted
 *       202:
 *         description: Account deleted, media cleanup pending
 *       401:
 *         description: Unauthorized
 *       400:
 *         description: Invalid OTP
 */
router.post(
  "/delete",
  otpVerifyIpLimiter,
  validateBody(confirmAccountDeletionSchema),
  asyncHandler(AccountController.confirmDeletion),
);

/**
 * @swagger
 * /api/v1/account/abandon-onboarding:
 *   post:
 *     summary: Permanently delete an incomplete onboarding account when leaving setup
 *     tags: [Account]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Incomplete onboarding account permanently deleted
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Completed accounts must use the OTP deletion flow
 */
router.post(
  "/abandon-onboarding",
  asyncHandler(AccountController.abandonOnboarding),
);

export default router;
