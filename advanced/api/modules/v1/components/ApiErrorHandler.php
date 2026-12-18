<?php

namespace api\modules\v1\components;

use api\modules\v1\exceptions\PluginAccessConfigUnavailableException;
use api\modules\v1\exceptions\ResourceInfoConfirmationRequiredException;
use yii\web\ErrorHandler;

/** Preserves Yii error responses, adding only explicitly defined protocol codes. */
class ApiErrorHandler extends ErrorHandler
{
    protected function convertExceptionToArray($exception)
    {
        if ($exception instanceof ResourceInfoConfirmationRequiredException) {
            return [
                'code' => 'resource_info_confirmation_required',
                'message' => $exception->getMessage(),
                'confirmationKey' => $exception->confirmationKey,
                'warnings' => $exception->warnings,
            ];
        }
        $result = parent::convertExceptionToArray($exception);
        if ($exception instanceof PluginAccessConfigUnavailableException) {
            $result['error_code'] = PluginAccessConfigUnavailableException::ERROR_CODE;
        }
        return $result;
    }
}
