<?php
namespace api\modules\v1\controllers;
use mdm\admin\components\AccessControl;
use bizley\jwt\JwtHttpBearerAuth;
use yii\filters\auth\CompositeAuth;
use api\modules\v1\services\ScenePublication;
use yii\rest\ActiveController;
use OpenApi\Annotations as OA;

class SnapshotController extends ActiveController
{

    public $modelClass = 'api\modules\v1\models\Snapshot';
    public function behaviors()
    {
        $behaviors = parent::behaviors();

        // add CORS filter
        $behaviors['corsFilter'] = [
            'class' => \yii\filters\Cors::class,
            'cors' => [
                'Origin' => ['*'],
                'Access-Control-Request-Method' => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
                'Access-Control-Request-Headers' => ['*'],
                'Access-Control-Allow-Credentials' => null,
                'Access-Control-Max-Age' => 86400,
                'Access-Control-Expose-Headers' => [
                    'X-Pagination-Total-Count',
                    'X-Pagination-Page-Count',
                    'X-Pagination-Current-Page',
                    'X-Pagination-Per-Page',
                ],
            ],
        ];

        $behaviors['authenticator'] = [
            'class' => CompositeAuth::class,
            'authMethods' => [
                JwtHttpBearerAuth::class,
            ],
            'except' => ['options'],
        ];

        $behaviors['access'] = [
            'class' => AccessControl::class,
        ];
        return $behaviors;
    }


    /**
     * @OA\Post(path="/v1/snapshot/take-photo", summary="创建或覆盖有编辑权限的场景快照", tags={"Verse"}, security={{"Bearer": {}}},
     * @OA\Parameter(name="verse_id", in="query", required=true, @OA\Schema(type="integer", minimum=1)),
     * @OA\Response(response=200, description="已保存的场景快照"), @OA\Response(response=400, description="场景 ID 无效或内容为空"),
     * @OA\Response(response=401, description="未认证"), @OA\Response(response=403, description="没有场景编辑权限"),
     * @OA\Response(response=404, description="场景不存在"),
     * @OA\Response(response=409, description="场景版本或幂等键冲突"),
     * @OA\RequestBody(required=false, @OA\JsonContent(ref="#/components/schemas/PublicationRequest")),
     * @OA\Response(response=422, description="素材信息需确认。素材缺失等普通错误不能确认跳过",
     *     @OA\JsonContent(oneOf={@OA\Schema(ref="#/components/schemas/ResourceInfoConfirmation"), @OA\Schema(type="object", required={"status","message"})})))
     */
    public function actionTakePhoto($verse_id)
    {
        return ScenePublication::takeLegacyPhoto($verse_id);
    }
}
