import { Router, Request, Response } from 'express';
import { customerService } from '../modules/customers/customerService.js';
import { authenticate } from '../middleware/auth.js';
import { GeoError } from '../modules/geo/geoTypes.js';

export const customerRouter = Router();

/**
 * GET /api/profile & GET /api/v1/profile
 * Retrieves customer profile and saved GSTINs
 */
customerRouter.get('/', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const profile = await customerService.getProfile(req.auth!.userId);
    if (!profile) {
      res.status(404).json({ success: false, error: 'PROFILE_NOT_FOUND', message: 'Customer profile not found.' });
      return;
    }
    res.status(200).json({
      success: true,
      profile,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'PROFILE_FETCH_FAILED',
      message: err.message || 'Failed to retrieve profile.',
    });
  }
});

/**
 * PUT /api/profile & PUT /api/v1/profile
 * Updates customer profile details
 */
customerRouter.put('/', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, accountType, defaultAddress, floorUnit, landmark, jobTag } = req.body;
    const updated = await customerService.updateProfile(req.auth!.userId, {
      name,
      email,
      accountType,
      defaultAddress,
      floorUnit,
      landmark,
      jobTag,
    });

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      profile: updated,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: 'PROFILE_UPDATE_FAILED',
      message: err.message || 'Failed to update profile.',
    });
  }
});

/**
 * POST /api/profile/saved-gstin & POST /api/v1/profile/saved-gstin
 * Saves or updates a statutory business GSTIN for the customer
 */
customerRouter.post('/saved-gstin', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const { gstin, legalBusinessName, tradeName, billingAddress, state, stateCode, pincode, isDefault } = req.body;

    if (!gstin || !legalBusinessName || !billingAddress || !state || !stateCode) {
      res.status(400).json({
        success: false,
        error: 'MISSING_FIELDS',
        message: 'gstin, legalBusinessName, billingAddress, state, and stateCode are mandatory statutory fields.',
      });
      return;
    }

    const result = await customerService.addSavedGstin(req.auth!.userId, {
      gstin,
      legalBusinessName,
      tradeName,
      billingAddress,
      state,
      stateCode,
      pincode,
      isDefault,
    });

    res.status(200).json({
      success: true,
      message: 'Business GSTIN registered successfully.',
      savedGstin: result.savedGstin,
      allSavedGstins: result.allSavedGstins,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: 'GSTIN_SAVE_FAILED',
      message: err.message || 'Failed to register business GSTIN.',
    });
  }
});

/**
 * GET /api/profile/consents & GET /api/v1/profile/consents
 * Retrieves DPDP granular privacy consents and history
 */
customerRouter.get('/consents', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const data = await customerService.getPrivacyConsents(req.auth!.userId);
    res.status(200).json({
      success: true,
      consents: data.consents,
      history: data.history,
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: 'CONSENT_FETCH_FAILED',
      message: err.message || 'Failed to fetch privacy consents.',
    });
  }
});

/**
 * PUT /api/profile/consents & PUT /api/v1/profile/consents
 * Updates granular DPDP privacy consents
 */
customerRouter.put('/consents', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const { consents, consentVersion, source } = req.body || {};
    const payload = consents && typeof consents === 'object' ? consents : req.body || {};
    const updated = await customerService.updatePrivacyConsents(req.auth!.userId, payload, {
      consentVersion,
      source,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.status(200).json({
      success: true,
      message: 'Privacy consents updated successfully.',
      consents: updated,
    });
  } catch (err: any) {
    res.status(400).json({
      success: false,
      error: 'CONSENT_UPDATE_FAILED',
      message: err.message || 'Failed to update privacy consents.',
    });
  }
});

/**
 * GET /api/profile/data-export & GET /api/v1/profile/data-export
 * Generates portable DPDP user data export
 */
customerRouter.get('/data-export', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const bundle = await customerService.exportUserData(req.auth!.userId);
    res.status(200).json({
      success: true,
      dataExport: bundle,
    });
  } catch (err: any) {
    const status = err.message === 'USER_NOT_FOUND' ? 404 : 500;
    res.status(status).json({
      success: false,
      error: 'DATA_EXPORT_FAILED',
      message: err.message || 'Failed to export personal data.',
    });
  }
});

/**
 * POST /api/profile/erasure & DELETE /api/profile
 * Executes DPDP personal-data erasure/anonymization while preserving statutory tax/ledger history
 */
const handleErasureRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await customerService.requestAccountErasure(req.auth!.userId, {
      reason: typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : undefined,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    if (result.status === 'BLOCKED_ACTIVE_LIABILITIES') {
      res.status(409).json({
        success: false,
        error: 'ERASURE_BLOCKED_ACTIVE_LIABILITIES',
        message: result.blockedReason,
        erasure: result,
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: 'Account personal data erased/anonymized; statutory financial and tax records retained per legal obligation.',
      erasure: result,
    });
  } catch (err: any) {
    const status = err.message === 'USER_NOT_FOUND' ? 404 : 500;
    res.status(status).json({
      success: false,
      error: 'ERASURE_FAILED',
      message: err.message || 'Failed to process account erasure request.',
    });
  }
};

customerRouter.post('/erasure', authenticate, handleErasureRequest);
customerRouter.delete('/', authenticate, handleErasureRequest);

function handleAddressGeoError(res: Response, err: any, fallbackCode: string): void {
  if (err instanceof GeoError) {
    res.status(err.statusCode).json({
      success: false,
      error: err.code,
      ...(err.reasonCode ? { reasonCode: err.reasonCode } : {}),
      message: err.message,
    });
    return;
  }
  res.status(400).json({
    success: false,
    error: fallbackCode,
    message: err.message || 'Address operation failed.',
  });
}

customerRouter.get('/addresses', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const addresses = await customerService.listSavedAddresses(req.auth!.userId);
    res.status(200).json({ success: true, addresses });
  } catch (err: any) {
    handleAddressGeoError(res, err, 'ADDRESS_LIST_FAILED');
  }
});

customerRouter.post('/addresses', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await customerService.createSavedAddress(req.auth!.userId, req.body || {});
    res.status(201).json({ success: true, ...result });
  } catch (err: any) {
    handleAddressGeoError(res, err, 'ADDRESS_CREATE_FAILED');
  }
});

const handleUpdateAddress = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await customerService.updateSavedAddress(
      req.auth!.userId,
      req.params.addressId,
      req.body || {}
    );
    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    handleAddressGeoError(res, err, 'ADDRESS_UPDATE_FAILED');
  }
};

customerRouter.put('/addresses/:addressId', authenticate, handleUpdateAddress);
customerRouter.patch('/addresses/:addressId', authenticate, handleUpdateAddress);

customerRouter.post('/addresses/:addressId/select', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await customerService.selectSavedAddress(req.auth!.userId, req.params.addressId);
    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    handleAddressGeoError(res, err, 'ADDRESS_SELECT_FAILED');
  }
});

customerRouter.delete('/addresses/:addressId', authenticate, async (req: Request, res: Response): Promise<void> => {
  try {
    await customerService.deleteSavedAddress(req.auth!.userId, req.params.addressId);
    res.status(200).json({ success: true, message: 'Saved address removed.' });
  } catch (err: any) {
    handleAddressGeoError(res, err, 'ADDRESS_DELETE_FAILED');
  }
});
