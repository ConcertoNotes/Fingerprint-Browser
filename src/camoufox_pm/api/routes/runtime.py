"""Isolation browser kernel readiness, multi-kernel catalog, and custom kernel management endpoints."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from camoufox_pm.api.dependencies import get_profile_manager
from camoufox_pm.api.models.system import ApiResponse
from camoufox_pm.core.browser_install import BrowserStatus, browser_installer
from camoufox_pm.core.isolation.chrome_presets import SUPPORTED_FIREFOX_MAJORS
from camoufox_pm.core.kernels import KernelInfo, KernelRegistry

router = APIRouter()


class KernelCatalogData(BaseModel):
    kernels: list[KernelInfo]
    default_kernel_id: str
    supported_chrome_majors: list[int]
    supported_firefox_majors: list[int]


class RegisterCustomKernelRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    family: Literal["chromium", "firefox"]
    brand: Literal["chrome", "edge", "firefox", "camoufox"] | None = None
    executable_path: str = Field(..., min_length=1, max_length=1024)
    version: str | None = Field(None, max_length=64)


class SetDefaultKernelRequest(BaseModel):
    kernel_id: str = Field(..., min_length=1, max_length=128)


def _registry() -> KernelRegistry:
    manager = get_profile_manager()
    return KernelRegistry(manager.storage.db._connection)


@router.get(
    "/system/browser",
    response_model=ApiResponse[BrowserStatus],
    operation_id="get_browser_status",
    summary="Get isolation browser kernel installation status.",
)
async def browser_status():
    return ApiResponse(data=browser_installer.status())


@router.post(
    "/system/browser/install",
    response_model=ApiResponse[BrowserStatus],
    operation_id="install_browser",
    summary="Initialize or download the isolation browser kernel.",
)
async def install_browser():
    return ApiResponse(data=browser_installer.start())


@router.get(
    "/system/kernels",
    response_model=ApiResponse[KernelCatalogData],
    operation_id="list_browser_kernels",
    summary="List built-in, auto-discovered (Camoufox/Firefox/Chrome/Edge), and custom browser kernels.",
)
async def list_browser_kernels():
    kernels = _registry().list_kernels()
    default_id = next((k.id for k in kernels if k.is_default), "embedded-chromium")
    return ApiResponse(
        success=True,
        message=f"{len(kernels)} browser kernels detected",
        data=KernelCatalogData(
            kernels=kernels,
            default_kernel_id=default_id,
            supported_chrome_majors=sorted(
                {
                    k.major
                    for k in kernels
                    if k.family == "chromium" and k.available and k.major is not None
                },
                reverse=True,
            ),
            supported_firefox_majors=list(SUPPORTED_FIREFOX_MAJORS),
        ),
    )


@router.post(
    "/system/kernels/custom",
    response_model=ApiResponse[KernelInfo],
    operation_id="register_custom_kernel",
    summary="Register a custom external Chromium or Firefox/Camoufox kernel binary.",
)
async def register_custom_kernel(request: RegisterCustomKernelRequest):
    try:
        created = _registry().register_custom_kernel(
            name=request.name,
            family=request.family,
            brand=request.brand,
            executable_path=request.executable_path,
            version=request.version,
        )
        return ApiResponse(success=True, message="Custom kernel registered", data=created)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete(
    "/system/kernels/custom/{kernel_id:path}",
    response_model=ApiResponse[dict[str, Any]],
    operation_id="remove_custom_kernel",
    summary="Remove a user-registered custom browser kernel.",
)
async def remove_custom_kernel(kernel_id: str):
    try:
        removed = _registry().remove_custom_kernel(kernel_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not removed:
        raise HTTPException(status_code=404, detail=f"Custom kernel {kernel_id} not found")
    return ApiResponse(success=True, message="Custom kernel removed", data={"removed": kernel_id})


@router.post(
    "/system/kernels/default",
    response_model=ApiResponse[KernelInfo],
    operation_id="set_default_kernel",
    summary="Set the default browser kernel for new profiles.",
)
async def set_default_kernel(request: SetDefaultKernelRequest):
    try:
        chosen = _registry().set_default_kernel(request.kernel_id)
        return ApiResponse(success=True, message="Default kernel updated", data=chosen)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
